// The second test file in this repository, and it is here for the same reason as
// the first: a mistake in the IP check does not announce itself.
//
// If the range matching is wrong by one bit, everything deploys, everybody on
// the list still gets in, and `./a51 doctor` is happy. The only sign would be a
// stranger getting in too. So the matching, and every path that has to end in a
// refusal, is pinned here.
//
//   node workers/shared/ip-allowlist.test.mjs

import assert from 'node:assert/strict';
import { allowlistGate, parseAllowlist } from './ip-allowlist.js';

const logs = [];
for (const level of ['debug', 'warn', 'error']) {
  console[level] = (text) => logs.push({ level, ...JSON.parse(text) });
}

function ask(env, headers = {}) {
  logs.length = 0;
  const gate = allowlistGate(new Request('https://host.test/some/path?q=1', { headers }), env, 'test');
  return gate.on ? (gate.response ? gate.response.status : 'allowed') : 'off';
}
const on = (ips, extra = {}) => ({ IP_ALLOWLIST_MODE: '1', IP_ALLOWLIST: ips, ...extra });
const from = (ip) => ({ 'CF-Connecting-IP': ip });
let checks = 0;
const check = (actual, expected, label) => { assert.equal(actual, expected, label); checks += 1; };

// Off means off, and silent, even when the other variables are set.
for (const mode of [undefined, '', '0', 'false', ' FALSE ']) {
  check(ask({ IP_ALLOWLIST_MODE: mode, IP_ALLOWLIST: 'junk' }), 'off', `mode ${mode}`);
  check(logs.length, 0, 'the gate logs nothing while it is off');
}
for (const mode of ['1', 'true', 'TRUE']) {
  check(ask({ IP_ALLOWLIST_MODE: mode, IP_ALLOWLIST: '203.0.113.7' }, from('203.0.113.7')), 'allowed', `mode ${mode}`);
}
check(ask({ IP_ALLOWLIST_MODE: 'yes', IP_ALLOWLIST: '203.0.113.7' }, from('203.0.113.7')), 403, 'an unknown mode denies');

// A list that is missing, empty or broken in any one place denies everybody.
for (const list of [undefined, '', '  ', ',', '203.0.113.7,', '203.0.113.7,nope', '203.0.113.0/33', '203.0.113.0/',
  '203.0.113.0/-1', '203.0.113.0/24/1', '0.0.0.0/0', '::/0', '256.1.1.1', '203.0.113', '203.0.113.07',
  '203.0.113.7;198.51.100.1', '2001:db8::/129', '2001::db8::1', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7::8']) {
  check(ask(on(list), from('203.0.113.7')), 403, `list ${list}`);
  check(logs.some((l) => l.level === 'error' && l.event === 'ip_allowlist_error'), true, `list ${list} logs an error`);
}

// Matching, on both sides of every boundary.
const cases = [
  ['203.0.113.7', '203.0.113.7', 'allowed'], ['203.0.113.7', '203.0.113.8', 403],
  ['203.0.113.0/24', '203.0.113.0', 'allowed'], ['203.0.113.0/24', '203.0.113.255', 'allowed'],
  ['203.0.113.0/24', '203.0.112.255', 403], ['203.0.113.0/24', '203.0.114.0', 403],
  ['203.0.113.9/24', '203.0.113.200', 'allowed'],
  ['203.0.113.128/25', '203.0.113.127', 403], ['203.0.113.128/25', '203.0.113.128', 'allowed'],
  ['203.0.113.4/31', '203.0.113.5', 'allowed'], ['203.0.113.4/31', '203.0.113.6', 403],
  ['128.0.0.0/1', '200.1.1.1', 'allowed'], ['128.0.0.0/1', '127.255.255.255', 403],
  [' 198.51.100.1 , 203.0.113.0/24 ', '198.51.100.1', 'allowed'], ['198.51.100.1,203.0.113.0/24', '203.0.113.50', 'allowed'],
  ['2001:db8::/32', '2001:DB8:ffff::1', 'allowed'], ['2001:db8::/32', '2001:db9::1', 403],
  ['2001:db8:1:2::/64', '2001:db8:1:2:aaaa:bbbb:cccc:dddd', 'allowed'], ['2001:db8:1:2::/64', '2001:db8:1:3::1', 403],
  ['2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001', 'allowed'],
  // An IPv4 entry says nothing about IPv6, and the other way round.
  ['0.0.0.0/1', '::1', 403], ['::/1', '1.2.3.4', 403],
];
for (const [list, ip, expected] of cases) check(ask(on(list), from(ip)), expected, `${ip} against ${list}`);

// The address comes from CF-Connecting-IP and nowhere else.
check(ask(on('203.0.113.7'), { 'X-Forwarded-For': '203.0.113.7', 'X-Real-IP': '203.0.113.7', 'True-Client-IP': '203.0.113.7' }), 403, 'other headers are ignored');
check(ask(on('203.0.113.7'), { ...from('198.51.100.9'), 'X-Forwarded-For': '203.0.113.7' }), 403, 'and cannot override it');
for (const ip of ['', 'unknown', '203.0.113.7, 203.0.113.7', '203.0.113.7:443']) {
  check(ask(on('203.0.113.7'), from(ip)), 403, `unreadable address "${ip}"`);
}

// No header at all denies, unless the development override is set. The override
// covers that one case. It does not help a wrong address or a broken list.
const dev = { IP_ALLOWLIST_DEV_ALLOW_MISSING_IP: '1' };
check(ask(on('203.0.113.7')), 403, 'no header');
check(ask(on('203.0.113.7', dev)), 'allowed', 'no header, with the override');
check(ask(on('203.0.113.7', dev), from('198.51.100.9')), 403, 'wrong address, with the override');
check(ask(on('203.0.113.7', dev), from('')), 403, 'empty header, with the override');
check(ask(on('', dev)), 403, 'empty list, with the override');

// An exception inside the check is a refusal too.
const broken = allowlistGate({ method: 'GET', url: 'https://host.test/', headers: { get() { throw new Error('boom'); } } }, on('203.0.113.7'), 'test');
check(broken.response.status, 403, 'a throwing check denies');

// Logs carry the address and the path. The query string stays out.
ask(on('203.0.113.7'), from('198.51.100.9'));
const denied = logs.find((l) => l.event === 'ip_allowlist_denied');
check([denied.level, denied.ip, denied.path].join(' '), 'warn 198.51.100.9 /some/path', 'denial log');
ask(on('203.0.113.7'), from('203.0.113.7'));
check(logs.map((l) => `${l.level} ${l.event}`).join(), 'debug ip_allowlist_allowed', 'allowed log');

// The body is JSON, and gives nothing away about the list.
const refused = allowlistGate(new Request('https://host.test/mcp', { method: 'POST' }), on('203.0.113.7'), 'test').response;
check(refused.headers.get('content-type').startsWith('application/json'), true, 'JSON content type');
check(JSON.stringify(await refused.json()), '{"error":"Forbidden","reason":"source_ip_not_allowed"}', 'body');
check(parseAllowlist('203.0.113.7').entries.length, 1, 'parse');

console.log(`ok, ${checks} checks passed`);
