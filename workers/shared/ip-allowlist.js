// IP allowlist mode: the source IP check that the dashboard and Autopilot run
// before anything else.
//
// The mode is off unless IP_ALLOWLIST_MODE is set, and while it is off this file
// does nothing at all. When it is on, the allowlist is the only thing standing
// in front of both Workers. Cloudflare Access is gone and Autopilot does not ask
// for a key. So every doubt in here ends in a refusal: a list we cannot read, an
// address we cannot read, or a bug that throws.
//
// The CLI imports this same file to validate .env before it deploys anything.
// Keep it that way. Two parsers that disagree about what a valid range looks
// like is how somebody ends up locked out, or let in.
//
// The black hole never imports this. Targets have to be able to reach it.

export const DENY_REASON = 'source_ip_not_allowed';

const IPV4_BITS = 32;
const IPV6_BITS = 128;

function parseIPv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    // No leading zeros. Some tools read 010 as 8 and some read it as 10, and an
    // allowlist is a bad place to guess.
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
    value = (value << 8n) | BigInt(part);
  }
  return { bits: IPV4_BITS, value };
}

function parseIPv6(text) {
  if (!text.includes(':') || !/^[0-9a-f:]+$/i.test(text)) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const written = head.length + tail.length;
  // Without `::` all eight groups must be there. With it, at least one must not.
  if (halves.length === 1 ? written !== 8 : written > 7) return null;

  const groups = [...head, ...Array(8 - written).fill('0'), ...tail];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(`0x${group}`);
  }
  return { bits: IPV6_BITS, value };
}

/** One address as { bits, value }, or null if it is not a plain IPv4 or IPv6. */
export function parseAddress(text) {
  if (typeof text !== 'string') return null;
  return parseIPv4(text) || parseIPv6(text);
}

function parseEntry(text) {
  const [ip, prefixText, ...rest] = text.split('/');
  if (rest.length) return null;
  const address = parseAddress(ip);
  if (!address) return null;
  if (prefixText === undefined) return { ...address, prefix: address.bits };
  if (!/^(0|[1-9][0-9]{0,2})$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  // A /0 matches the whole internet, which is exactly the open access this mode
  // promises never to give. Treat it as a mistake.
  if (prefix < 1 || prefix > address.bits) return null;
  return { ...address, prefix };
}

/**
 * Parse IP_ALLOWLIST. Returns { entries } or { error }.
 *
 * One bad entry fails the whole list. Skipping it would quietly leave out
 * somebody the operator believes is on the list, and they would only find out
 * when that person gets a 403.
 */
export function parseAllowlist(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { error: 'IP_ALLOWLIST is empty or missing' };
  }
  const entries = [];
  for (const part of String(raw).split(',')) {
    const text = part.trim();
    const entry = parseEntry(text);
    if (!entry) return { error: `IP_ALLOWLIST has an entry that is not a valid IP or CIDR range: "${text}"` };
    entries.push({ ...entry, text });
  }
  return { entries };
}

export function isAllowed(address, entries) {
  return entries.some((entry) => {
    if (entry.bits !== address.bits) return false;
    const shift = BigInt(entry.bits - entry.prefix);
    return (entry.value >> shift) === (address.value >> shift);
  });
}

/**
 * Read IP_ALLOWLIST_MODE. Returns 'off', 'on' or 'invalid'.
 *
 * Something like "yes" comes back as invalid. Whoever wrote it clearly wanted
 * something, so guessing "off" would be the wrong way to be wrong.
 */
export function allowlistMode(env) {
  const raw = env.IP_ALLOWLIST_MODE;
  const value = raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase();
  if (value === '' || value === '0' || value === 'false') return 'off';
  if (value === '1' || value === 'true') return 'on';
  return 'invalid';
}

const isTrue = (value) => ['1', 'true'].includes(String(value ?? '').trim().toLowerCase());

function decide(request, env, mode) {
  const ip = request.headers.get('CF-Connecting-IP');

  if (mode === 'invalid') {
    return { allow: false, ip, reason: 'bad_config', error: 'IP_ALLOWLIST_MODE must be 1, true, 0, false or empty' };
  }
  const { entries, error } = parseAllowlist(env.IP_ALLOWLIST);
  if (error) return { allow: false, ip, reason: 'bad_config', error };

  // Cloudflare sets this header on every request that comes through its edge, so
  // a missing one means we are not running behind Cloudflare. In practice that
  // is local development, and it has to be asked for by name. The CLI never
  // sends this variable to a deployed Worker.
  if (ip === null) {
    if (isTrue(env.IP_ALLOWLIST_DEV_ALLOW_MISSING_IP)) return { allow: true, ip, reason: 'dev_override' };
    return { allow: false, ip, reason: 'missing_ip' };
  }

  const address = parseAddress(ip);
  if (!address) return { allow: false, ip, reason: 'unreadable_ip' };
  return isAllowed(address, entries)
    ? { allow: true, ip, reason: 'listed' }
    : { allow: false, ip, reason: 'not_listed' };
}

/**
 * The gate. Call it first, before any other work.
 *
 *   { on: false }             the mode is off, carry on as normal
 *   { on: true }              the source IP is allowed
 *   { on: true, response }    refused, return this response and stop
 *
 * With no operator keys in play these log lines are the only record of who did
 * what, so every refusal is logged as a warning and every allowed request at
 * debug level.
 */
export function allowlistGate(request, env, worker) {
  const mode = allowlistMode(env);
  if (mode === 'off') return { on: false };

  let verdict;
  try {
    verdict = decide(request, env, mode);
  } catch (err) {
    verdict = { allow: false, ip: null, reason: 'check_failed', error: String((err && err.message) || err) };
  }

  const line = { worker, ip: verdict.ip, method: request.method, path: pathOf(request), reason: verdict.reason };
  if (verdict.allow) {
    console.debug(JSON.stringify({ event: 'ip_allowlist_allowed', ...line }));
    return { on: true };
  }

  if (verdict.error) {
    console.error(JSON.stringify({ event: 'ip_allowlist_error', worker, error: verdict.error, effect: 'denying all requests' }));
  }
  console.warn(JSON.stringify({ event: 'ip_allowlist_denied', ...line }));
  return {
    on: true,
    response: Response.json(
      { error: 'Forbidden', reason: DENY_REASON },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    ),
  };
}

function pathOf(request) {
  try { return new URL(request.url).pathname; } catch { return null; }
}
