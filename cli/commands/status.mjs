// `./a51 status` is a one-screen answer to "what is deployed, and where".
//
// Read-only, and deliberately shallow: it reports what `.env` says plus whether
// each Worker exists. It does not verify bindings, DNS, routing or policies.
// That is `./a51 doctor`, which costs a dozen API calls and probes the live
// hosts. Keeping the two apart means `status` is the cheap glance and `doctor`
// is the real check, and the closing line says so rather than leaving a reader
// to guess which one they wanted.
//
// Deliberately no row counts. D1 bills per row read, so `SELECT COUNT(*)` over
// the capture tables costs real reads for a number nobody acts on. The dashboard
// makes the same trade (docs/decisions.md).

import { loadContext } from '../lib/context.mjs';
import { heading, section, plain, color, kv, table, info, sym } from '../lib/log.mjs';
import { listUsers } from '../lib/users.mjs';
import { allowlistState } from '../lib/ip-allowlist.mjs';

const unset = color.dim('(not set)');

export async function run() {
  const { env, cf, accountId } = await loadContext();

  heading(`AREA 51 ${color.dim('deployment status')}`);

  section('Account');
  kv('account', accountId);
  kv('zone', env.CLOUDFLARE_ZONE || unset);

  section('Endpoints');
  kv('AREA 51', env.DASHBOARD_HOSTNAME ? color.cyan(`https://${env.DASHBOARD_HOSTNAME}`) : unset);
  kv('Autopilot', env.AUTOPILOT_HOSTNAME ? color.cyan(`https://${env.AUTOPILOT_HOSTNAME}/mcp`) : unset);

  section('Black holes');
  await printBlackHoles(cf, accountId, env);

  section('Workers');
  await printWorkers(cf, accountId, env);

  section('Storage');
  kv('database', `${env.D1_DATABASE_NAME || unset} ${color.dim(env.D1_DATABASE_ID || '(no id)')}`);
  kv('email', env.R2_BUCKET_NAME || unset);
  kv('uploads', env.R2_FILES_BUCKET_NAME || unset);

  section('Retention');
  kv('schedule', `${env.CLEANUP_CRON || unset} ${color.dim('UTC')}`);
  kv('requests', `keep newest ${env.CLEANUP_REQUESTS_KEEP || '?'} rows`);
  kv('emails', `delete after ${env.CLEANUP_EMAIL_MAX_AGE_DAYS || '?'} days ${color.dim('(starred kept forever)')}`);
  const purge = (env.CLEANUP_AUTOPILOT_PURGE || 'monthly').toLowerCase();
  kv('/-/ purge', purge === 'off'
    ? color.dim('off')
    : `${purge} ${color.dim(purge === 'monthly' ? '(first Sunday)' : purge === 'weekly' ? '(Sundays)' : '')}`);

  const ipMode = allowlistState(env);
  if (ipMode.on || ipMode.error || ipMode.accessRemoved) {
    section('IP allowlist mode');
    if (ipMode.error) kv('mode', color.red(ipMode.error));
    else if (ipMode.on !== ipMode.accessRemoved) kv('mode', color.yellow(`turning ${ipMode.on ? 'on' : 'off'}, run ./a51 setup to finish`));
    else kv('mode', color.green('on'));
    if (ipMode.entries.length) kv('allowed', ipMode.entries.map((e) => e.text).join(', '));
  }

  section(ipMode.on ? 'Operators (kept, not in use)' : 'Operators');
  await printUsers(cf, accountId, env);
  kv('session', env.ACCESS_SESSION_DURATION || color.dim('(default)'));

  plain('');
  info(color.dim('This reads .env and checks which Workers exist. To verify bindings, DNS,'));
  info(color.dim('routing and policies against Cloudflare, and probe the live hosts, run'));
  info(color.dim('`./a51 doctor`.'));
  plain('');
  return 0;
}

/**
 * The `domains` table, as a table.
 *
 * One column, because the table has one column. Every black hole serves HTTP on
 * every path and captures mail at every address, so the surfaces are spelled out
 * once underneath rather than repeated, identically, on every row.
 *
 * The primary is marked. It is not a column in the table and must not become
 * one: .env's BLACK_HOLE_HOSTNAME names the zone this deployment runs on, which
 * is why `./a51 black-holes remove` refuses it.
 */
async function printBlackHoles(cf, accountId, env) {
  if (!env.D1_DATABASE_ID) {
    plain(`  ${sym.warn} ${color.yellow('no database yet, run ./a51 setup')}`);
    return;
  }

  let rows = [];
  try {
    rows = await cf.d1Rows(accountId, env.D1_DATABASE_ID, 'SELECT domain FROM domains ORDER BY domain');
  } catch (err) {
    plain(`  ${sym.fail} ${color.red(`could not read the domains table: ${err.message}`)}`);
    return;
  }
  if (!rows.length) {
    plain(`  ${sym.warn} ${color.yellow('none configured')} ${color.dim('./a51 black-holes add <host>')}`);
    return;
  }

  const primary = String(env.BLACK_HOLE_HOSTNAME || '').trim().toLowerCase();
  for (const row of rows) {
    const mark = primary && row.domain.trim().toLowerCase() === primary ? color.dim('  primary') : '';
    plain(`  ${color.cyan(row.domain)}${mark}`);
  }
  plain(`  ${color.dim('each serves https://<host>/<any path> and captures <anything>@<host>')}`);
}

/**
 * The operators, from the `users` table. It is the same list that gates the dashboard
 * (via the Cloudflare Access allow-list) and Autopilot (via each row's key hash).
 * Key ids are public and printed; the keys themselves are stored only as hashes.
 */
async function printUsers(cf, accountId, env) {
  if (!env.D1_DATABASE_ID) {
    plain(`  ${sym.warn} ${color.yellow('no database yet, run ./a51 setup')}`);
    return;
  }
  let users = [];
  try {
    users = await listUsers(cf, accountId, env.D1_DATABASE_ID);
  } catch (err) {
    plain(`  ${sym.fail} ${color.red(`could not read the users table: ${err.message}`)}`);
    return;
  }
  if (!users.length) {
    plain(`  ${sym.warn} ${color.yellow('none')} ${color.dim('nobody can log in or call Autopilot; ./a51 users add')}`);
    return;
  }
  const out = [[color.dim('EMAIL'), color.dim('KEY ID'), color.dim('ADDED')]];
  for (const u of users) out.push([color.cyan(u.email), u.key_id, color.dim((u.created_at || '').slice(0, 10))]);
  table(out);
}

/** Which Workers exist. Existence only; `doctor` checks their bindings. */
async function printWorkers(cf, accountId, env) {
  const targets = [
    ['black holes', env.WORKER_NAME],
    ['autopilot', env.AGENT_WORKER_NAME],
    ['cleanup', env.CLEANUP_WORKER_NAME],
    ['dashboard', env.DASHBOARD_WORKER_NAME],
  ];
  for (const [label, name] of targets) {
    if (!name) {
      kv(label, unset);
      continue;
    }
    let script = null;
    try {
      script = await cf.getWorkerSettings(accountId, name);
    } catch (err) {
      kv(label, `${name} ${color.yellow(`unreadable (${err.message})`)}`);
      continue;
    }
    kv(label, `${name} ${script ? color.green('deployed') : color.red('not deployed')}`);
  }
}
