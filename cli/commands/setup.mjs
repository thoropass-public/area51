// `./a51 setup` provisions an entire AREA 51 deployment from a Cloudflare API
// token and a domain that is already on the account.
//
// The whole command is idempotent. Re-running it after a failure, after editing
// .env, or after a code change is the normal way to converge the deployment on
// what .env says it should be. Nothing here deletes data.
//
// Order matters in three places:
//   * storage before workers,  because a worker whose D1 id is empty won't deploy
//   * worker before catch-all, because Email Routing refuses to target a worker
//                              that does not exist yet
//   * code before hostnames,   because a Custom Domain cannot be bound to a
//                              worker that has not been uploaded yet

import { loadEnv, saveEnv, ensureEnvFile, envPath } from '../lib/env.mjs';
import { Cloudflare } from '../lib/cloudflare.mjs';
import { step, ok, skip, warn, plain, heading, color, resetSteps, die, setStepTotal, hint } from '../lib/log.mjs';
import { ask, confirm, select, typeToConfirm, closePrompts } from '../lib/prompt.mjs';
import { resolveAccount, verifyToken, zoneForHostname } from '../lib/context.mjs';
import {
  ensureDatabase, applySchema, ensureBuckets, ensureBlackHole, ensureDestinationAddress,
  ensureWorkerHostname,
  inspectZoneTakeover, describeTakeover, findHostnameConflict, attempt,
} from '../lib/provision.mjs';
import { printTokenPermissions } from '../lib/permissions.mjs';
import { deployWorker, wranglerBin, WORKER_TARGETS } from '../lib/wrangler.mjs';
import { listUsers, upsertUser, normalizeEmail, mcpRegisterLines, syncOperators, allowListFrom } from '../lib/users.mjs';
import {
  requireUsableAllowlist, unreachableEntries, removeAccess, waitForAccess, finishSwitchOff, probeGate,
} from '../lib/ip-allowlist.mjs';

const DEFAULTS = {
  D1_DATABASE_NAME: 'area51',
  R2_BUCKET_NAME: 'area51-emails',
  R2_FILES_BUCKET_NAME: 'area51-files',
  WORKER_NAME: 'area51-black-holes',
  AGENT_WORKER_NAME: 'area51-autopilot',
  CLEANUP_WORKER_NAME: 'area51-cleanup',
  DASHBOARD_WORKER_NAME: 'area51-dashboard',
  ACCESS_SESSION_DURATION: '24h',
  CLEANUP_REQUESTS_KEEP: '1000',
  CLEANUP_EMAIL_MAX_AGE_DAYS: '90',
  CLEANUP_CRON: '0 6 * * *',
  CLEANUP_AUTOPILOT_PURGE: 'monthly',
};

/** Zero Trust team names allow lowercase letters, digits and dashes. */
function teamNameFrom(zoneName) {
  return zoneName.replace(/\./g, '-').replace(/[^a-z0-9-]/gi, '').toLowerCase().slice(0, 60);
}

export async function run(args) {
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const dryRun = flags.has('--dry-run');

  heading('AREA 51 setup');
  plain(color.dim('Provisions D1, R2, four Workers (dashboard included), DNS, Email Routing'));
  plain(color.dim('and Cloudflare Access on your own Cloudflare account. Safe to re-run.'));

  if (ensureEnvFile()) {
    plain('');
    ok(`created .env from .env.example`);
  }
  // A key that exists in .env but is empty falls back to the default, so
  // blanking a line in .env is a way to reset it rather than to break a deploy.
  const fromFile = Object.fromEntries(Object.entries(loadEnv()).filter(([, v]) => v !== ''));
  const env = { ...DEFAULTS, ...fromFile };

  // ── 1. credentials ────────────────────────────────────────────────────────
  resetSteps();
  // Thirteen numbered steps, so each header can say [3/13] and a reader can tell
  // how much is left. Keep this in step with the step() calls below.
  setStepTotal(13);

  // IP allowlist mode. Off by default, and with it off `leavingAllowlist` is false
  // too, so none of the branches on these two run.
  const ipMode = requireUsableAllowlist(env);
  const leavingAllowlist = !ipMode.on && ipMode.accessRemoved;
  if (leavingAllowlist) setStepTotal(14);
  if (ipMode.on) {
    plain('');
    warn(`IP allowlist mode is on. Only ${ipMode.entries.map((e) => e.text).join(', ')} will reach the dashboard and Autopilot.`);
    const unreachable = unreachableEntries(ipMode);
    if (unreachable.length) {
      warn(`${unreachable.join(', ')} can never match, because Cloudflare sees public addresses only.`);
      hint('Use the public IP your VPN sends traffic from, not an address inside it.');
    }
  }

  step('Cloudflare credentials');

  if (!env.CLOUDFLARE_API_TOKEN) {
    plain('');
    printTokenPermissions();
    const token = await ask('  Cloudflare API token', '', { required: true });
    env.CLOUDFLARE_API_TOKEN = token.trim();
    saveEnv({ CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN });
    ok(`stored the token in ${envPath} (gitignored, mode 600)`);
  } else {
    skip('using CLOUDFLARE_API_TOKEN from .env');
  }

  const cf = new Cloudflare(env.CLOUDFLARE_API_TOKEN);

  // The account comes first, and the order is forced rather than chosen:
  // verifying an Account API token is itself an account-scoped call, so there is
  // nothing to verify against until the id is known.
  if (!env.CLOUDFLARE_ACCOUNT_ID) {
    env.CLOUDFLARE_ACCOUNT_ID = await resolveAccount(cf, env);
  } else {
    skip(`account ${color.bold(env.CLOUDFLARE_ACCOUNT_ID)} (from .env)`);
  }
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  await verifyToken(cf, accountId);

  // ── 2. zone + hostnames ───────────────────────────────────────────────────
  step('Domain and hostnames');

  if (!env.CLOUDFLARE_ZONE) {
    const zones = (await cf.listZones(accountId)) || [];
    if (!zones.length) {
      die('this account has no active zones.\n  Add a domain to Cloudflare first (dashboard → Add a site), then re-run `./a51 setup`.');
    }
    env.CLOUDFLARE_ZONE = await select(
      'Which domain should AREA 51 be deployed on?',
      zones.map((z) => ({ value: z.name, label: z.name, hint: z.status })),
    );
  } else {
    skip(`zone ${color.bold(env.CLOUDFLARE_ZONE)} (from .env)`);
  }

  const zone = await zoneForHostname(cf, accountId, env.CLOUDFLARE_ZONE);
  if (!zone) {
    die(`no active Cloudflare zone named "${env.CLOUDFLARE_ZONE}" is visible to this token.\n  Check the spelling, that the domain is on account ${accountId}, and that the token has Zone:Read.`);
  }
  const zoneName = zone.name;

  // The layout is fixed, and none of it is asked. The black hole is the zone
  // itself; AREA 51 and Autopilot are fixed subdomains of it.
  //
  // Why the apex, specifically: the catch-all rule that delivers mail to the
  // catcher is zone-scoped, and it covers the apex plus every subdomain enabled
  // for Email Routing. Nothing at all can capture mail on the zone until the
  // apex is a black hole, because that is what puts the catch-all there. Making
  // it the black hole establishes that foundation once, and makes the HTTP host
  // and the mail domain the same string. `./a51 black-holes add` takes the apex
  // and nothing else for the same reason.
  //
  // .env still wins for the other two hostnames. One already set there is used
  // as-is, so an operator who needs a different layout writes it by hand and
  // re-runs. No prompt, and no way to get there by accident.
  env.BLACK_HOLE_HOSTNAME = zoneName;
  env.DASHBOARD_HOSTNAME = env.DASHBOARD_HOSTNAME || `area51.${zoneName}`;
  env.AUTOPILOT_HOSTNAME = env.AUTOPILOT_HOSTNAME || `autopilot.${zoneName}`;

  // A deployment created before the layout was fixed may carry a subdomain black
  // hole in .env. Moving it to the apex is the right migration, but doing it
  // silently would leave the old hostname still bound to the worker and still
  // listed in the `domains` table, which is a black hole nobody chose. Say so,
  // and name the command that clears it.
  const previousBlackHole = fromFile.BLACK_HOLE_HOSTNAME;
  if (previousBlackHole && previousBlackHole !== zoneName) {
    warn(`the black hole moves from ${previousBlackHole} to the apex ${color.bold(zoneName)}`);
    plain(color.dim(`      ${previousBlackHole} stays bound to ${env.WORKER_NAME} and stays in the domains table.`));
    plain(color.dim(`      Drop it with \`./a51 black-holes remove ${previousBlackHole}\` if you no longer want it.`));
  }

  plain('');
  plain(`  ${color.bold(zoneName)} becomes the black hole:`);
  plain('');
  plain(`    ${color.dim('HTTP callbacks ')}  https://${color.bold(zoneName)}/<anything>`);
  plain(`    ${color.dim('Email callbacks')}  <anything>@${color.bold(zoneName)}`);
  plain(`    ${color.dim('AREA 51        ')}  https://${env.DASHBOARD_HOSTNAME} ${color.dim(ipMode.on ? 'the dashboard, allowed IPs only' : 'the dashboard, behind Cloudflare Access')}`);
  plain(`    ${color.dim('Autopilot      ')}  https://${env.AUTOPILOT_HOSTNAME} ${color.dim(ipMode.on ? 'MCP / REST for agents, allowed IPs only' : 'MCP / REST for agents, per-operator key')}`);
  plain('');

  if (!(await confirmZoneTakeover(cf, zone, env, { dryRun }))) {
    plain('\n  Nothing was changed. Re-run `./a51 setup` and pick another zone.');
    closePrompts();
    return 1;
  }

  // Preflight, before the plan, so a name that is already taken is visible early.
  // It reports rather than exits: the rest of the deployment is still worth
  // provisioning, and the conflicting hostname's own steps are skipped below.
  const hostConflicts = await findDerivedHostnameConflicts(cf, accountId, zone, env);

  env.FALLBACK_ADDRESS = await ask(
    '  Fallback inbox (only used if an email capture fails; blank to skip)',
    env.FALLBACK_ADDRESS || '',
  );

  // ── 3. the first operator ─────────────────────────────────────────────────
  step('Your operator account');
  // Setup provisions exactly one operator: you. Everyone else is added later
  // with `./a51 users add`, which is also the only way to mint a key.
  //
  // Both doors are opened from this one answer. The address goes on the
  // Cloudflare Access allow-list, which is what keeps the dashboard private.
  // There is no way to opt out of that. The dashboard has no login of its own,
  // and its API can read every captured request and every captured email, so a
  // deployment without Access in front of it is a public archive of client data.
  // (A `--no-access` flag used to exist; it was removed, because all it bought
  // was the ability to publish that archive in one keystroke.) The same address
  // gets an Autopilot API key, minted in step 6 once the schema exists.
  //
  // A blocked prerequisite (Zero Trust not activated yet) needs no flag: the
  // Access step degrades into a follow-up like any other, so the rest of the
  // deployment still lands and the summary says plainly that it is unprotected.
  // Operators live in D1 and nowhere else, so there is no .env value to consult
  // here: the question is answered by the database itself. On a re-run against a
  // live deployment D1_DATABASE_ID is already set, the table already has rows,
  // and setup stays quiet. Only a deployment with no operators asks.
  //
  // The answer is held in `firstOperator` for the rest of this run and never
  // written to .env: a second copy of "who may log in" is exactly what this
  // design removed.
  let firstOperator = '';
  let existingOperators = [];
  if (env.D1_DATABASE_ID) {
    try {
      existingOperators = await listUsers(cf, accountId, env.D1_DATABASE_ID);
    } catch { /* no database, no table, no permission; fall through and ask */ }
  }
  if (ipMode.on) {
    skip(`not needed in IP allowlist mode (${existingOperators.length} kept in the database)`);
  } else if (existingOperators.length) {
    skip(`${existingOperators.length} operator${existingOperators.length === 1 ? '' : 's'} already configured: ${existingOperators.map((u) => u.email).join(', ')}`);
  } else {
    plain('');
    plain('  The dashboard has no login of its own. Cloudflare Access is the only thing');
    plain('  keeping it private. Cloudflare emails a one-time PIN to this address, so it');
    plain('  must be a real inbox you can read (not an address on the black-hole domain).');
    plain('');
    plain('  The same address gets an Autopilot API key, shown once at the end.');
    plain('');
    const answer = await ask('  Your email address', '', { required: true });
    const parsed = normalizeEmail(answer);
    if (!parsed.ok) die(parsed.reason);
    firstOperator = parsed.email;
  }
  if (!env.ACCESS_TEAM_NAME) env.ACCESS_TEAM_NAME = teamNameFrom(zoneName);

  saveEnv({
    CLOUDFLARE_ZONE: zoneName,
    BLACK_HOLE_HOSTNAME: env.BLACK_HOLE_HOSTNAME,
    DASHBOARD_HOSTNAME: env.DASHBOARD_HOSTNAME,
    AUTOPILOT_HOSTNAME: env.AUTOPILOT_HOSTNAME,
    FALLBACK_ADDRESS: env.FALLBACK_ADDRESS || '',
    ACCESS_TEAM_NAME: env.ACCESS_TEAM_NAME,
    ACCESS_SESSION_DURATION: env.ACCESS_SESSION_DURATION,
    D1_DATABASE_NAME: env.D1_DATABASE_NAME,
    R2_BUCKET_NAME: env.R2_BUCKET_NAME,
    R2_FILES_BUCKET_NAME: env.R2_FILES_BUCKET_NAME,
    WORKER_NAME: env.WORKER_NAME,
    AGENT_WORKER_NAME: env.AGENT_WORKER_NAME,
    CLEANUP_WORKER_NAME: env.CLEANUP_WORKER_NAME,
    DASHBOARD_WORKER_NAME: env.DASHBOARD_WORKER_NAME,
    CLEANUP_REQUESTS_KEEP: env.CLEANUP_REQUESTS_KEEP,
    CLEANUP_EMAIL_MAX_AGE_DAYS: env.CLEANUP_EMAIL_MAX_AGE_DAYS,
    CLEANUP_CRON: env.CLEANUP_CRON,
    CLEANUP_AUTOPILOT_PURGE: env.CLEANUP_AUTOPILOT_PURGE,
  });

  // ── 4. plan + confirmation ────────────────────────────────────────────────
  step('Plan');
  const plan = [
    `D1 database        ${env.D1_DATABASE_NAME}${env.D1_DATABASE_ID ? color.dim(` (existing ${env.D1_DATABASE_ID})`) : ''}`,
    `R2 buckets         ${env.R2_BUCKET_NAME}, ${env.R2_FILES_BUCKET_NAME}`,
    `Worker             ${env.WORKER_NAME} → https://${env.BLACK_HOLE_HOSTNAME}`,
    `Worker             ${env.AGENT_WORKER_NAME} → https://${env.AUTOPILOT_HOSTNAME}`,
    `Worker             ${env.CLEANUP_WORKER_NAME} (cron ${env.CLEANUP_CRON}, no domain)`,
    `Worker             ${env.DASHBOARD_WORKER_NAME} → https://${env.DASHBOARD_HOSTNAME}`,
    `Email Routing      *@${zoneName} → ${env.WORKER_NAME}`,
    ipMode.on
      ? `Cloudflare Access  ${color.yellow('removed')}, with its policy and email list`
      : `Cloudflare Access  ${env.DASHBOARD_HOSTNAME} for ${firstOperator || existingOperators.map((u) => u.email).join(', ')}`,
    `Operator           ${firstOperator ? `${firstOperator} ${color.dim('(+ an Autopilot key, shown once at the end)')}` : color.dim('unchanged')}`,
  ];
  plain('');
  for (const line of plan) plain(`    ${line}`);
  plain('');

  if (dryRun) {
    warn('--dry-run: stopping before any change is made. .env has been updated with the values above.');
    closePrompts();
    return 0;
  }

  if (!(await confirm('  Provision this on Cloudflare now?', true))) {
    plain('\n  Nothing was changed. Re-run `./a51 setup` when ready.');
    closePrompts();
    return 1;
  }

  const followUps = [...hostConflicts.map((c) => ({ label: c.label, detail: c.detail }))];
  const taken = new Set(hostConflicts.map((c) => c.key));
  const dashboardHostFree = !taken.has('DASHBOARD_HOSTNAME');
  const autopilotHostFree = !taken.has('AUTOPILOT_HOSTNAME');

  // Wrangler only uploads code. If it is missing, everything provisioned over the
  // REST API (storage, DNS, Email Routing, Access) is still worth doing, so this
  // records a follow-up and skips the four upload steps instead of aborting.
  let canUpload = true;
  if (!wranglerBin()) {
    canUpload = false;
    warn('wrangler is not installed, so provisioning will continue but no code can be uploaded');
    followUps.push({
      label: 'no code was uploaded (wrangler is not installed)',
      detail: 'Run `npm install` in the repository root, then `./a51 deploy all`.',
    });
  }

  // ── 5. storage ────────────────────────────────────────────────────────────
  // Two things the rest of the run needs come out of this step, because both
  // live in D1 and D1 does not exist until now: the operator's freshly minted
  // key (printed once, in the summary) and the Access allow-list (read from the
  // users table rather than kept as a second copy in .env).
  let mintedKey = null;
  let allowed = [];
  step('Storage (D1 + R2)');
  const dbStep = await attempt(
    followUps,
    `could not create or read the D1 database ${env.D1_DATABASE_NAME}`,
    () => ensureDatabase(cf, accountId, env.D1_DATABASE_NAME, env.D1_DATABASE_ID),
    'Create it by hand: `npx wrangler d1 create ' + env.D1_DATABASE_NAME + '`, put the id in D1_DATABASE_ID in .env, then re-run `./a51 setup`.',
  );
  const db = dbStep.value || { id: env.D1_DATABASE_ID || '' };
  if (db.id) {
    env.D1_DATABASE_ID = db.id;
    saveEnv({ D1_DATABASE_ID: db.id });
    await attempt(
      followUps,
      'could not apply db/schema.sql',
      () => applySchema(cf, accountId, db.id),
      'Apply it by hand: `npx wrangler d1 execute ' + env.D1_DATABASE_NAME + ' --remote --file=db/schema.sql`, or re-run `./a51 doctor --fix`.',
    );

    // The operator row, now that there is a table to put it in. This is what
    // makes setup idempotent for users: re-running against a live deployment
    // finds the row and leaves the existing key alone, because minting a new one
    // would silently break every agent already registered with the old.
    const seeded = await attempt(
      followUps,
      `could not add ${firstOperator || 'the first operator'} to the users table`,
      async () => {
        if (!firstOperator) return null;
        const existing = await listUsers(cf, accountId, db.id);
        if (existing.some((u) => u.email === firstOperator)) return null;
        return upsertUser(cf, accountId, db.id, firstOperator);
      },
      `Add yourself by hand once the cause is fixed: \`./a51 users add ${firstOperator || ''}\`.`,
    );
    // Held in memory for the summary only. Like every other key this one is
    // printed once and never written anywhere: not to .env, not to disk. If it
    // scrolls away, `./a51 users rotate-key` issues another.
    mintedKey = seeded.value;
    if (mintedKey) ok(`added ${color.bold(firstOperator)} as an operator ${color.dim(`(key id ${mintedKey.keyId})`)}`);
    else if (seeded.ok && firstOperator) skip(`${firstOperator} is already an operator, so keeping their existing key`);

    // Everyone in the table, which from here on is the only allow-list there is.
    const listed = ipMode.on ? { value: [] } : await attempt(
      followUps,
      'could not read the users table to build the Access allow-list',
      () => allowListFrom(cf, accountId, db.id),
      'Fix the cause, then run `./a51 users sync`. Until it succeeds the dashboard is UNPROTECTED.',
    );
    allowed = listed.value || [];
  } else {
    // Everything downstream binds to this id. Say so once, here, rather than
    // letting four later steps fail for the same reason.
    warn('no database id, so the workers and the dashboard cannot be bound to storage');
  }
  await attempt(
    followUps,
    'could not create the R2 buckets',
    () => ensureBuckets(cf, accountId, { emails: env.R2_BUCKET_NAME, files: env.R2_FILES_BUCKET_NAME }, followUps),
  );

  // ── leaving IP allowlist mode ─────────────────────────────────────────────
  // The Workers that are live still check the source IP. Access has to be back,
  // and seen answering on the real hostname, before they are replaced with ones
  // that do not.
  let holdGated = false;
  if (leavingAllowlist) {
    step('Restore Cloudflare Access');
    const before = followUps.length;
    await attempt(
      followUps,
      `could not restore Cloudflare Access on ${env.DASHBOARD_HOSTNAME}`,
      () => syncOperators(cf, accountId, env, { followUps, force: true }),
      'Fix the cause, then run `./a51 setup` again.',
    );
    if (followUps.length === before && await waitForAccess(env.DASHBOARD_HOSTNAME)) {
      ok(`${env.DASHBOARD_HOSTNAME} shows the Access login again`);
    } else {
      holdGated = true;
      warn('Access is not answering yet, so the dashboard and Autopilot keep the IP check');
      followUps.push({
        label: 'IP allowlist mode is still active',
        detail: 'Cloudflare Access was not confirmed on the dashboard, so the IP check stays in place.\nRun `./a51 setup` again in a minute.',
      });
    }
  }

  // ── 6. workers ────────────────────────────────────────────────────────────
  const skipUploads = !canUpload || !db.id;

  step(`Deploy ${WORKER_TARGETS['black-holes'].label}`);
  if (skipUploads) {
    skip(canUpload ? 'skipped, no database id to bind' : 'skipped, wrangler is not installed');
  } else if (!deployWorker('black-holes', env).ok) {
    followUps.push({ label: `${env.WORKER_NAME} failed to deploy`, detail: 'Fix the error above, then run `./a51 deploy black-holes`.' });
  }

  step(`Deploy ${WORKER_TARGETS.autopilot.label}`);
  // No secret to install. Autopilot authenticates against the D1 users table, so
  // its credentials travel with the database rather than with the deploy. That
  // is what makes `./a51 users add` take effect without one.
  let autopilotLive = false;
  if (skipUploads) {
    skip(canUpload ? 'skipped, no database id to bind' : 'skipped, wrangler is not installed');
  } else if (holdGated) {
    skip('skipped, waiting for Cloudflare Access');
  } else if (deployWorker('autopilot', env).ok) {
    autopilotLive = true;
  } else {
    followUps.push({ label: `${env.AGENT_WORKER_NAME} failed to deploy`, detail: 'Fix the error above, then run `./a51 deploy autopilot`.' });
  }

  step(`Deploy ${WORKER_TARGETS.cleanup.label}`);
  if (skipUploads) {
    skip(canUpload ? 'skipped, no database id to bind' : 'skipped, wrangler is not installed');
  } else if (deployWorker('cleanup', env).ok) {
    ok(`retention cron registered: ${env.CLEANUP_CRON} (UTC)`);
  } else {
    followUps.push({ label: `${env.CLEANUP_WORKER_NAME} failed to deploy`, detail: 'Fix the error above, then run `./a51 deploy cleanup`. Without it, nothing trims old data.' });
  }

  step(`Deploy ${WORKER_TARGETS.dashboard.label}`);
  // Its D1 and R2 bindings are declared in dashboard/wrangler.toml.template and
  // travel with this upload, so the worker is never live without them.
  let dashboardLive = false;
  if (skipUploads) {
    skip(canUpload ? 'skipped, no database id to bind' : 'skipped, wrangler is not installed');
  } else if (holdGated) {
    skip('skipped, waiting for Cloudflare Access');
  } else if (deployWorker('dashboard', env).ok) {
    dashboardLive = true;
  } else {
    followUps.push({ label: `${env.DASHBOARD_WORKER_NAME} failed to deploy`, detail: 'Fix the error above, then run `./a51 deploy dashboard`.' });
  }

  if (leavingAllowlist && autopilotLive && dashboardLive) finishSwitchOff(env);

  // ── 7. hostnames ──────────────────────────────────────────────────────────
  step('Black hole hostname');
  await attempt(
    followUps,
    `could not finish setting up the black hole ${env.BLACK_HOLE_HOSTNAME}`,
    () => ensureBlackHole(cf, accountId, {
      hostname: env.BLACK_HOLE_HOSTNAME,
      workerName: env.WORKER_NAME,
      databaseId: db.id,
      followUps,
    }),
    `Re-run \`./a51 black-holes add ${env.BLACK_HOLE_HOSTNAME}\` once the cause is fixed.`,
  );
  await attempt(
    followUps,
    `could not register the fallback inbox ${env.FALLBACK_ADDRESS || '(unset)'}`,
    () => ensureDestinationAddress(cf, accountId, env.FALLBACK_ADDRESS, followUps),
  );

  // Both derived hostnames bind the same way: a Custom Domain on their worker,
  // with Cloudflare managing the DNS record. Neither is ever seized; see
  // ensureWorkerHostname.
  step('Autopilot hostname');
  if (!autopilotHostFree) {
    skip(`${env.AUTOPILOT_HOSTNAME} skipped, a foreign DNS record is in the way (see follow-ups)`);
  } else {
    await ensureWorkerHostname(cf, accountId, {
      hostname: env.AUTOPILOT_HOSTNAME,
      workerName: env.AGENT_WORKER_NAME,
      followUps,
    });
  }

  // ── 8. dashboard hostname ─────────────────────────────────────────────────
  step('Dashboard hostname');
  if (!dashboardHostFree) {
    skip(`${env.DASHBOARD_HOSTNAME} skipped, a foreign DNS record is in the way (see follow-ups)`);
  } else {
    await ensureWorkerHostname(cf, accountId, {
      hostname: env.DASHBOARD_HOSTNAME,
      workerName: env.DASHBOARD_WORKER_NAME,
      followUps,
    });
  }

  // ── 9. access ─────────────────────────────────────────────────────────────
  step('Cloudflare Access');
  // Whether the dashboard ended up protected is measured, not assumed. Both this
  // `attempt` and `ensureAccess` itself report failures by pushing follow-ups, so
  // a growth in the list is the one reliable signal that Access did not fully
  // land, and the summary needs to say so loudly rather than congratulate you.
  const followUpsBeforeAccess = followUps.length;
  // Exactly the path `./a51 users sync` takes: read the operators out of D1,
  // replace the Zero Trust list with them, and point the Access policy at that
  // list. Setup deliberately does not have its own version of this, because a
  // second implementation is how the two ways of writing the same thing drift apart.
  //
  // `force` because setup must converge the application itself, not just the
  // list: on a first run there is no application yet, and on a re-run the policy
  // is what has to be proven correct.
  if (ipMode.on) {
    // Going the other way: the Workers just deployed check the source IP, so
    // Access can go. removeAccess confirms that with Cloudflare first.
    const removed = await attempt(
      followUps,
      'could not finish removing Cloudflare Access',
      () => removeAccess(cf, accountId, env, followUps),
      'The IP check is live either way. Fix the cause, then run `./a51 setup` again.',
    );
    if (removed.value) await reportGate(env, followUps);
  } else if (leavingAllowlist) {
    skip('already handled above');
  } else {
    await attempt(
      followUps,
      `could not configure Cloudflare Access on ${env.DASHBOARD_HOSTNAME}`,
      () => syncOperators(cf, accountId, env, { followUps, force: true }),
      'Re-run `./a51 users sync` once the cause is fixed. Until it succeeds the dashboard is UNPROTECTED.',
    );
  }
  const accessProtected = followUps.length === followUpsBeforeAccess;

  // ── done ──────────────────────────────────────────────────────────────────
  // While leaving IP allowlist mode the dashboard is covered at every point, by
  // the IP check or by Access, so the "NOT protected" warning would be wrong.
  printSummary(env, mintedKey, accessProtected || ipMode.on || leavingAllowlist, ipMode.on);

  if (followUps.length) {
    heading(`${color.yellow(`Needs a human (${followUps.length})`)}`);
    plain('');
    followUps.forEach((f, i) => {
      plain(`  ${color.yellow(String(i + 1) + '.')} ${f.label}`);
      hint(f.detail);
      plain('');
    });
    plain(`  Everything else is provisioned. Re-run ${color.bold('./a51 setup')} after fixing these:`);
    plain('  it only changes what is still wrong.');
    closePrompts();
    return 2;
  }

  closePrompts();
  return 0;
}

/**
 * The one genuinely destructive thing setup does: it takes a whole zone over.
 * Email Routing locks its own MX across the zone, and the apex address record
 * is replaced by the catcher's Custom Domain, so any site or mailbox on that
 * domain stops working, and neither change is undone by walking away.
 *
 * The disclaimer always prints. When the zone actually has something to lose it
 * names the exact records and escalates to a typed confirmation, so hijacking a
 * domain somebody is using cannot happen on a reflexive Enter. A clean burner
 * zone gets a plain y/N, which keeps the loud path rare enough to still mean
 * something when it fires.
 *
 * Returns false if the operator backs out.
 */
async function confirmZoneTakeover(cf, zone, env, { dryRun = false } = {}) {
  plain(`  ${color.yellow('Use a domain you do not use for anything else.')}`);
  plain('');
  plain('  Setup takes over the entire zone:');
  plain(`    · Email Routing is enabled and ${color.bold('LOCKS')} its own MX records, redirecting`);
  plain(`      all mail for *@${zone.name} to ${env.WORKER_NAME}.`);
  plain(`    · The apex (@) address record is replaced by a Custom Domain on that`);
  plain(`      same worker, so ${zone.name} stops serving whatever it serves today.`);
  plain('    · Every path and every address on the domain becomes a public trap.');
  plain('');

  const doomed = describeTakeover(await inspectZoneTakeover(cf, zone));

  if (doomed.length) {
    warn(`${color.bold(zone.name)} is already in use. These records will be replaced or overridden:`);
    plain('');
    for (const line of doomed) plain(`      ${color.red(line)}`);
    plain('');
  }

  // --dry-run changes nothing, so there is nothing to consent to. It still
  // prints everything above, which makes it the safe way to find out what a
  // zone would lose before committing to it.
  if (dryRun) {
    skip('--dry-run: no confirmation needed, nothing will be taken over');
    return true;
  }

  if (!doomed.length) {
    return confirm(`  Make ${color.bold(zone.name)} a black hole?`, true);
  }

  return typeToConfirm(
    'TAKEOVER',
    `${zone.name} already serves traffic or mail. Continuing breaks it, and the\nMX records Email Routing writes are locked afterward.`,
  );
}

/**
 * Both private hostnames are derived rather than asked, so a name that is
 * already taken has to be caught here. Otherwise it surfaces much later as an
 * opaque Cloudflare error part-way through provisioning, with half a deployment
 * already built.
 *
 * Ownership is tested FIRST, and against the Workers API rather than DNS, so
 * re-running against a live deployment stays a no-op: the record found at
 * area51.<zone> on the second run is the one the first run created. Without that
 * test this check would refuse every deployment it had ever built.
 *
 * The apex is deliberately not checked. Replacing the record there is the
 * documented intent of the takeover confirmed above, not a collision.
 */
async function findDerivedHostnameConflicts(cf, accountId, zone, env) {
  // Both are Custom Domains on a worker, so both ask the same question against
  // the same API.
  const checks = [
    ['DASHBOARD_HOSTNAME', env.DASHBOARD_HOSTNAME, env.DASHBOARD_WORKER_NAME],
    ['AUTOPILOT_HOSTNAME', env.AUTOPILOT_HOSTNAME, env.AGENT_WORKER_NAME],
  ].map(([key, hostname, workerName]) => ({
    key,
    hostname,
    isOurs: async () => {
      const bound = (await cf.listWorkerDomains(accountId, workerName)) || [];
      return bound.some((d) => d.hostname === hostname);
    },
  }));

  const conflicts = [];
  for (const check of checks) {
    // Only names inside the selected zone are checked here. A hostname an
    // operator deliberately pointed at another zone in .env is theirs to own,
    // and its provisioning step resolves its own zone anyway.
    if (check.hostname !== zone.name && !check.hostname.endsWith(`.${zone.name}`)) {
      skip(`${check.hostname} is outside ${zone.name}, so it is left to its provisioning step`);
      continue;
    }
    let conflict = null;
    try {
      conflict = await findHostnameConflict(cf, zone, check.hostname, check.isOurs);
    } catch {
      // The check itself failing is not a reason to stop; the provisioning step
      // will surface a real problem with its own message.
      continue;
    }
    if (!conflict) continue;
    const shown = conflict.records.map((r) => `${r.type} ${r.name} → ${r.content}`).join('\n      ');
    warn(`${check.hostname} already has a DNS record that is not part of this deployment:`);
    plain(`      ${color.red(shown)}`);
    conflicts.push({
      key: check.key,
      hostname: check.hostname,
      label: `${check.hostname} is taken by a DNS record that is not this deployment's`,
      detail:
        `      ${shown}\n` +
        `Delete it (dashboard → ${zone.name} → DNS), or set ${check.key} in .env to a\n` +
        `hostname that is free, then re-run \`./a51 setup\`.`,
    });
  }
  return conflicts;
}

/** Try both hosts from here and say what they did. A bad answer is a follow-up. */
async function reportGate(env, followUps) {
  for (const [hostname, path] of [[env.AUTOPILOT_HOSTNAME, '/domains'], [env.DASHBOARD_HOSTNAME, '/']]) {
    let result;
    // Deleting an Access application and binding a new hostname both take a
    // little while to reach every edge.
    for (let i = 0; i < 6; i++) {
      if (i) await new Promise((resolve) => { setTimeout(resolve, 5000); });
      result = await probeGate(hostname, path, env);
      if (result.level === 'ok') break;
    }
    if (result.level === 'ok') ok(result.message);
    else {
      warn(result.message);
      followUps.push({ label: result.message, detail: 'Run `./a51 doctor` in a minute. If it still says this, do not rely on the instance until it is fixed.' });
    }
  }
}

function printSummary(env, mintedKey, accessProtected, allowlistOn = false) {
  heading('Deployed');
  plain('');
  plain(`  AREA 51      ${color.cyan(`https://${env.DASHBOARD_HOSTNAME}`)}`);
  plain(`  Autopilot    ${color.cyan(`https://${env.AUTOPILOT_HOSTNAME}/mcp`)}`);
  plain('');
  // The two callback surfaces are listed separately and spelled out in full.
  // Merging them into one "any address @<host>" line is what used to hand out
  // a mail domain that did not exist whenever the black hole was a subdomain.
  plain(`  ${color.bold('Black hole')} ${color.dim('point targets at these:')}`);
  plain('');
  plain(`    HTTP callbacks   ${color.cyan(`https://${env.BLACK_HOLE_HOSTNAME}/<anything>`)}`);
  plain(`    Email callbacks  ${color.cyan(`<anything>@${env.BLACK_HOLE_HOSTNAME}`)}`);
  plain('');
  // A key exists in readable form for exactly this moment. On a re-run against a
  // live deployment there is no new key. The existing one still works and
  // cannot be reprinted, so point at the command that replaces it instead.
  if (allowlistOn) {
    plain(`  ${color.bold('IP allowlist mode')} ${color.dim('the source IP is the only check, and no key is needed')}`);
    plain('');
    plain(`    claude mcp add autopilot https://${env.AUTOPILOT_HOSTNAME}/mcp --transport http`);
    plain('');
  } else if (mintedKey) {
    plain(`  ${color.bold('Your Autopilot key')} ${color.dim('shown once, now:')}`);
    plain('');
    plain(`    ${color.bold(color.green(mintedKey.key))}`);
    plain('');
    plain(`  ${color.bold('Register Autopilot with Claude Code:')}`);
    plain('');
    for (const line of mcpRegisterLines(env.AUTOPILOT_HOSTNAME, mintedKey.key)) plain(`    ${line}`);
    plain('');
  } else {
    plain(`  ${color.bold('Autopilot')} ${color.dim('the existing operators keep their keys')}`);
    plain('');
    plain('    Only a hash of each is stored, so none can be shown again. If one is lost:');
    plain('      ./a51 users rotate-key <email>');
    plain('');
  }
  plain(`  ${color.bold('Verify:')}`);
  plain('');
  plain(`    curl -i https://${env.BLACK_HOLE_HOSTNAME}/hello        ${color.dim('# 404! Not Found, and a row in Requests')}`);
  plain(`    ./a51 status                                            ${color.dim('# what is deployed, and what is missing')}`);
  plain(`    ./a51 doctor                                            ${color.dim('# check every binding end to end')}`);
  plain('');
  if (!accessProtected) {
    plain(`  ${color.red('!')} ${color.bold('The dashboard is NOT protected.')} Anyone who finds`);
    plain(`    ${color.cyan(`https://${env.DASHBOARD_HOSTNAME}`)} can read every captured request and email.`);
    plain(`    Fix the Access follow-up below, then run ${color.bold('./a51 users sync')}.`);
    plain('');
  }
  plain(`  DNS and certificates can take a minute or two to go live. Docs: ${color.dim('docs/README.md')}`);
}
