// The CLI's side of IP allowlist mode.
//
// The check itself lives in workers/shared/ip-allowlist.js and runs in the Workers.
// This file decides what may be deployed, and does the part that has to happen
// in a set order: taking Cloudflare Access away, and putting it back.
//
// The order is what keeps the dashboard from ever being open:
//
//   turning on    deploy the Workers with the IP check, confirm Cloudflare has
//                 them, then delete Access
//   turning off   put Access back, see it answer on the live hostname, then
//                 deploy the Workers without the IP check
//
// IP_ALLOWLIST_ACCESS_REMOVED in .env remembers which side of that we are on. It is
// written just before Access is deleted and cleared once the ordinary Workers
// are live again. A deployment that never uses the mode never sees it.
//
// Nothing here touches the D1 `users` table. The operators stay there in both
// modes, which is what makes going back possible.

import { allowlistMode, parseAllowlist, parseAddress, isAllowed, DENY_REASON } from '../../workers/shared/ip-allowlist.js';
import { saveEnv } from './env.mjs';
import { ok, skip, warn, color, die } from './log.mjs';
import { ACCESS_LIST_NAME, carriedOverDestinations } from './provision.mjs';

export const GATED_TARGETS = ['dashboard', 'autopilot'];

const isTrue = (v) => ['1', 'true'].includes(String(v ?? '').trim().toLowerCase());

/**
 * Where this deployment stands, from .env alone.
 *
 *   on             .env asks for the mode
 *   accessRemoved  a previous run took Access away and it is not back yet
 *   error          the settings cannot be used as they are
 */
export function allowlistState(env) {
  const mode = allowlistMode(env);
  const accessRemoved = isTrue(env.IP_ALLOWLIST_ACCESS_REMOVED);
  const state = { on: mode === 'on', accessRemoved, error: null, entries: [] };

  if (mode === 'invalid') {
    state.error = `IP_ALLOWLIST_MODE is "${env.IP_ALLOWLIST_MODE}". Use 1 or true to turn it on, or leave it empty.`;
  } else if (mode === 'on') {
    const parsed = parseAllowlist(env.IP_ALLOWLIST);
    if (parsed.error) state.error = `${parsed.error}.`;
    else if (isTrue(env.IP_ALLOWLIST_DEV_ALLOW_MISSING_IP)) {
      state.error = 'IP_ALLOWLIST_DEV_ALLOW_MISSING_IP is for local development. Move it from .env to a .dev.vars file.';
    } else state.entries = parsed.entries;
  }
  return state;
}

/** Stop if the settings are unusable. Better here than after a deploy. */
export function requireUsableAllowlist(env) {
  const state = allowlistState(env);
  if (state.error) die(`${state.error}\n  Nothing was changed. Fix it in .env and run the command again.`);
  return state;
}

/** Stop a command that would add, change or remove an operator or a key. */
export function refuseUserChanges(env) {
  const state = allowlistState(env);
  if (state.error) die(state.error);
  if (state.on) {
    die([
      'this instance is in IP allowlist mode, so operators and keys cannot be changed.',
      '  Nothing was touched, and the existing operators are still in the database.',
      '  To manage them again, clear IP_ALLOWLIST_MODE in .env and run `./a51 setup`.',
    ].join('\n'));
  }
  if (state.accessRemoved) {
    die([
      'this instance is still in IP allowlist mode, because switching it off has not finished.',
      '  Run `./a51 setup` to restore Cloudflare Access, then try this again.',
    ].join('\n'));
  }
}

/** Stop `deploy` from finishing half a mode switch. Only `setup` may do that. */
export function refusePendingSwitch(env, targets) {
  if (!targets.some((t) => GATED_TARGETS.includes(t))) return;
  const state = requireUsableAllowlist(env);
  if (state.on === state.accessRemoved) return;
  die([
    state.on
      ? 'IP allowlist mode is on in .env but has not been applied yet.'
      : 'IP allowlist mode is off in .env, but Cloudflare Access has not been restored yet.',
    '  Deploying the dashboard or Autopilot now would leave the switch half done.',
    '  Run `./a51 setup`, which does it in a safe order.',
  ].join('\n'));
}

/**
 * Add the mode to a rendered wrangler.toml. With the mode off the text comes
 * back exactly as it went in.
 */
export function applyAllowlistConfig(rendered, target, env) {
  if (!GATED_TARGETS.includes(target)) return rendered;
  const state = requireUsableAllowlist(env);
  if (!state.on) return rendered;

  let out = rendered;
  if (target === 'dashboard') {
    const line = /^run_worker_first = \["\/api\/\*"\]$/gm;
    // If the template changes and this stops matching, the static files would go
    // out without the IP check. Refuse to deploy that.
    if ((out.match(line) || []).length !== 1) {
      die('could not find the run_worker_first line in dashboard/wrangler.toml.template, so IP allowlist mode cannot be applied safely.');
    }
    out = out.replace(line, 'run_worker_first = true\nbinding = "ASSETS"');
  }
  return `${out.trimEnd()}\n\n[vars]\nIP_ALLOWLIST_MODE = "1"\nIP_ALLOWLIST = ${JSON.stringify(allowlistText(state))}\n`;
}

const allowlistText = (state) => state.entries.map((e) => e.text).join(',');

// Cloudflare only ever sees public addresses, so an entry from one of these
// ranges can never match. 100.64.0.0/10 is the one people will hit, because it
// is where mesh VPNs give each machine its address.
const NEVER_PUBLIC = parseAllowlist('10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,127.0.0.0/8,fc00::/7,fe80::/10').entries;

/** Entries that look right but can never match a request through Cloudflare. */
export const unreachableEntries = (state) => state.entries.filter((e) => isAllowed(e, NEVER_PUBLIC)).map((e) => e.text);

/** Problems with what is deployed on the two Workers, as a list of sentences. */
export async function checkDeployedGate(cf, accountId, env) {
  const wanted = allowlistText(allowlistState(env));
  const problems = [];
  for (const name of [env.DASHBOARD_WORKER_NAME, env.AGENT_WORKER_NAME]) {
    const settings = await cf.getWorkerSettings(accountId, name);
    const value = (key) => ((settings && settings.bindings) || []).find((b) => b.name === key && b.type === 'plain_text')?.text;
    if (!settings) problems.push(`${name} is not deployed`);
    else if (value('IP_ALLOWLIST_MODE') !== '1') problems.push(`${name} is deployed without the IP check`);
    else if (value('IP_ALLOWLIST') !== wanted) problems.push(`${name} is running an older allowlist than the one in .env`);
  }
  return problems;
}

/**
 * Delete the Access application, its policy and the operator email list.
 *
 * The policy belongs to the application and goes with it. The list has to go
 * last, because Cloudflare will not delete one a policy still points at.
 * Returns true when nothing is left behind. The Zero Trust organization and the
 * one-time PIN login stay, since other applications may use them.
 */
export async function removeAccess(cf, accountId, env, followUps) {
  const problems = await checkDeployedGate(cf, accountId, env);
  if (problems.length) {
    warn(`Cloudflare Access was left alone: ${problems.join(', ')}`);
    followUps.push({
      label: 'Cloudflare Access was not removed, because the IP check is not live on both Workers',
      detail: `${problems.join('\n')}\nRun \`./a51 setup\` again.`,
    });
    return false;
  }

  const apps = (await cf.listAccessApps(accountId)) || [];
  const app = apps.find((a) => (a.domain || '').replace(/\/$/, '') === env.DASHBOARD_HOSTNAME);
  const others = carriedOverDestinations(app, env.DASHBOARD_HOSTNAME);
  if (others.length) {
    // Somebody added these by hand to protect something else. Deleting the
    // application would open them up, and the IP check does not cover them.
    warn(`Cloudflare Access was left alone, because the application also guards ${others.join(', ')}`);
    followUps.push({
      label: `the Access application also guards ${others.join(', ')}`,
      detail: 'Move those hostnames to an Access application of their own (dashboard → Zero Trust → Access → Applications), then run `./a51 setup` again.',
    });
    return false;
  }

  saveEnv({ IP_ALLOWLIST_ACCESS_REMOVED: '1' });
  env.IP_ALLOWLIST_ACCESS_REMOVED = '1';

  if (app) {
    await cf.deleteAccessApp(accountId, app.id);
    ok(`deleted the Access application on ${color.bold(env.DASHBOARD_HOSTNAME)} and its policy`);
  } else {
    skip('no Access application to delete');
  }

  const lists = (await cf.listZeroTrustLists(accountId)) || [];
  const list = lists.find((l) => l.id === env.ACCESS_LIST_ID)
    || lists.find((l) => l.name === ACCESS_LIST_NAME && (l.type || '').toUpperCase() === 'EMAIL');
  if (list) {
    await cf.deleteZeroTrustList(accountId, list.id);
    ok(`deleted the ${color.bold(list.name || ACCESS_LIST_NAME)} email list (the operators are still in D1)`);
  } else {
    skip('no operator email list to delete');
  }
  if (env.ACCESS_LIST_ID) {
    saveEnv({ ACCESS_LIST_ID: '' });
    env.ACCESS_LIST_ID = '';
  }
  return true;
}

/** Record that the ordinary Workers are live again and the switch is over. */
export function finishSwitchOff(env) {
  saveEnv({ IP_ALLOWLIST_ACCESS_REMOVED: '' });
  env.IP_ALLOWLIST_ACCESS_REMOVED = '';
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function get(url) {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  return { status: res.status, location: res.headers.get('location') || '', body: await res.text() };
}

const isAccessLogin = (res) => res.status >= 300 && res.status < 400 && /cloudflareaccess\.com/.test(res.location);

/** Wait until the live hostname answers with the Access login. */
export async function waitForAccess(hostname, { attempts = 12, delayMs = 5000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(delayMs);
    try {
      if (isAccessLogin(await get(`https://${hostname}/`))) return true;
    } catch { /* not answering yet */ }
  }
  return false;
}

/**
 * Ask a live host how it treats this machine, and say whether that is right.
 *
 * Cloudflare answers /cdn-cgi/trace itself on every hostname and reports the
 * address it sees us coming from. With that we know what the Worker should say,
 * so this works whether or not the machine is on the list.
 * Returns { level: 'ok' | 'warn' | 'fail', message }.
 */
export async function probeGate(hostname, path, env) {
  const host = `https://${hostname}`;
  let res;
  let ip = null;
  try {
    const trace = await get(`${host}/cdn-cgi/trace`);
    ip = (/^ip=(.+)$/m.exec(trace.body) || [])[1]?.trim() || null;
    res = await get(`${host}${path}`);
  } catch (err) {
    return { level: 'fail', message: `${host} did not respond: ${err.message}` };
  }

  const address = parseAddress(ip);
  const listed = address ? isAllowed(address, allowlistState(env).entries) : null;
  const refused = res.status === 403 && res.body.includes(DENY_REASON);

  if (isAccessLogin(res)) return { level: 'warn', message: `${host} still shows a Cloudflare Access login` };
  if (refused && listed) return { level: 'fail', message: `${host} refused this machine (${ip}), which is on the allowlist` };
  if (refused) return { level: 'ok', message: `${host} refuses this machine${ip ? ` (${ip})` : ''}, which is not on the allowlist` };
  if (res.status === 200 && listed) return { level: 'ok', message: `${host} lets this machine in (${ip} is on the allowlist)` };
  if (res.status === 200 && listed === false) return { level: 'fail', message: `${host} served content to ${ip}, which is NOT on the allowlist` };
  return { level: 'warn', message: `${host} answered ${res.status}, and that does not say whether the IP check works` };
}
