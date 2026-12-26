<div align="center">
  <img src="../.github/assets/brand/mark.png" alt="" width="64"/>
  <h1>AREA 51 documentation</h1>
  <p><em>Everything, in detail.</em></p>
</div>

The [project README](../README.md) is the introduction. These documents are the
reference: exhaustive enough that a newcomer can take the codebase over, and an
operator can debug an outage without paging anyone.

Three tiers, organized by *why you opened the page*:

- **[guides/](#guides)** for task-oriented reading. "How do I do this?"
- **[reference/](#reference)** for lookup. "What is the exact value, flag or route?"
- **[internals/](#internals)** for mechanism. "How does this actually work?"

Plus two cross-cutting documents everyone reads eventually:
[development](development.md) and [decisions](decisions.md).

---

## Start here

| If you are… | Read, in order |
|---|---|
| **Deploying it for the first time** | [guides/getting-started](guides/getting-started.md) → [guides/verify-deployment](guides/verify-deployment.md) |
| **Running an engagement with it** | [guides/usage](guides/usage.md) → [reference/cli](reference/cli.md) |
| **Operating it day to day** | [guides/operations](guides/operations.md) → [reference/configuration](reference/configuration.md) → [guides/troubleshooting](guides/troubleshooting.md) |
| **Upgrading an existing deployment** | [guides/upgrading](guides/upgrading.md) → [guides/verify-deployment](guides/verify-deployment.md) |
| **Wiring it into an AI agent** | [guides/usage → hand it to an agent](guides/usage.md#hand-the-engagement-to-an-agent) → [internals/autopilot](internals/autopilot.md) |
| **Taking over the codebase** | [internals/architecture](internals/architecture.md) → [development](development.md) → [decisions](decisions.md) |
| **Reviewing it before you trust it** | [internals/architecture](internals/architecture.md) → [reference/database](reference/database.md) → [decisions](decisions.md) |

## Guides

Task-oriented. Read top to bottom the first time; skim by heading afterward.

| Document | Covers |
|---|---|
| [getting-started](guides/getting-started.md) | Prerequisites, the API token and its exact permissions, hostname layout, what `./a51 setup` does at each step **and the manual dashboard equivalent for every one of them**, then verification |
| [verify-deployment](guides/verify-deployment.md) | What a healthy deployment looks like in the Cloudflare dashboard, screenshot by screenshot: the four Workers, D1, R2, and the Access application on its single hostname |
| [usage](guides/usage.md) | The engagement playbooks: blind SSRF, response control and redirects, XXE exfiltration, blind XSS beacons, email-driven flows, OAuth `redirect_uri` interception, payload hosting, agent-driven testing, noise control, evidence and clean-up |
| [operations](guides/operations.md) | Day-two: deploying changes, adding and removing black holes, putting subdomains on the catcher by hand (one, all of them, or mail), purging, retention, reading logs, health checks, key rotation, quotas and cost, renaming things, teardown |
| [ip-allowlist-mode](guides/ip-allowlist-mode.md) | An optional mode, off by default, that lets people in by source IP instead of Cloudflare Access and Autopilot keys: what you need first, how to switch it on and off, what gets refused and what it costs you |
| [troubleshooting](guides/troubleshooting.md) | Symptom → probable cause → fix, grouped by subsystem. Start with `./a51 doctor`, since most rows here are something it names for you |
| [upgrading](guides/upgrading.md) | Version to version, for the upgrades that need more than `git pull`. Currently v1.0.0 → v1.1.0: the dashboard moving off Pages, the schema migration, and the two steps `doctor` cannot verify for you |

## Reference

Lookup tables. Not meant to be read end to end.

| Document | Covers |
|---|---|
| [cli](reference/cli.md) | Every `./a51` command: arguments, flags, exit codes, what each one changes, plus recipes for common situations |
| [configuration](reference/configuration.md) | Every `.env` value: what reads it, what changing it costs, whether it needs a redeploy. Plus the constants that are deliberately hardcoded |
| [api](reference/api.md) | The dashboard's HTTP API: routes, parameters, response shapes, pagination and error conventions |
| [database](reference/database.md) | D1 tables column by column, both R2 buckets, indexes, migrations, and what is deliberately *not* stored |

## Internals

How each runtime piece behaves. Read the relevant page before changing one.

| Document | Covers |
|---|---|
| [architecture](internals/architecture.md) | The whole system on one page: components, both capture flows, and where every piece of state lives |
| [black-holes](internals/black-holes.md) | The catcher worker: HTTP handler, email handler, all-or-nothing capture, blacklist caching, file-backed endpoints, every log event |
| [autopilot](internals/autopilot.md) | The agent interface: REST routes, the eight MCP tools, constant-time auth, the `/-/*` guardrail, registering it with a client |
| [dashboard](internals/dashboard.md) | The frontend: the no-build-step rationale, file responsibilities, pins and match ribbons, conversation grouping, email rendering, expired-session handling |
| [cleanup](internals/cleanup.md) | The retention worker: what it deletes and in what order, why requests go by count and email by age, and what it never touches |

## Cross-cutting

| Document | Covers |
|---|---|
| [development](development.md) | The deploy-and-look loop (there is no local server), the code map, conventions per layer, testing, and how to add a route, a column, a command or an MCP tool |
| [decisions](decisions.md) | The design decision log: every non-obvious trade-off, and what undoing it costs. Read this before "fixing" something that looks wrong |

---

## Conventions used throughout

- **Black hole.** A Cloudflare zone handed over to AREA 51: every path on it
  serves the catcher, and every address on it is captured. One worker serves all
  of them, and the `domains` table records nothing per host but its name.
- **Endpoint.** A row mapping an exact URI path to a response. *Text-backed*
  (typed body, your status and headers) or *file-backed* (an uploaded object,
  server-owned response).
- **Catcher.** The Black Holes worker, the one Worker every black hole is bound
  to. "Catcher" and "Black Holes worker" mean the same thing; the short form is
  used throughout because it reads better in prose about traffic.
- **Capture.** A stored request or email.
- **Autopilot.** The agent-facing worker, and the `/-/*` namespace it is confined
  to.
- `./a51 …` is the CLI at the repository root. Anything routine has a command;
  where the Cloudflare dashboard is genuinely required, it is called out
  explicitly.

Documentation is expected to stay exhaustive. If a change alters behavior
described here, update the relevant document in the same commit. See
[development → conventions](development.md#conventions).
