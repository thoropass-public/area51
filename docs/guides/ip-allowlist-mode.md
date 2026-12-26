# IP allowlist mode

By default you sign in to the dashboard through Cloudflare Access, and agents
send Autopilot a key. IP allowlist mode replaces both with one question: is this
request coming from an IP address on your list?

It suits a team that already connects through a VPN, or works from an office with
a fixed address, and doesn't want a second login on top. It is off by default, and
if you never set the variables below, nothing about your deployment changes.

The black hole is not part of this. Targets have to be able to reach it, so it
stays public in both modes.

## Before you turn it on

**Use the public IP your traffic leaves from.** Cloudflare never sees the private
address a VPN gives your machine, such as `10.x.y.z` or `100.64.x.y`. You need a
VPN that sends traffic for both hostnames out through a public IP that doesn't
change. `setup` and `doctor` warn you if an entry on your list can never match.

**Think about IPv6.** If your VPN only carries IPv4, a laptop with its own
IPv6 connection may reach Cloudflare over that instead, and get refused. Either
route IPv6 through the VPN too and add that range, or turn IPv6 off for those
clients.

**Know what you are giving up:**

- **Everyone behind an allowed IP gets in.** If your VPN shares its public address
  with an office, so does your dashboard.
- **You lose names.** The logs show a source IP and a path. If the whole team
  leaves through one address, they all look the same.
- **A web page can act through your browser.** Without a login, a malicious page
  opened by somebody on the allowlist can make their browser send requests to the
  dashboard or Autopilot, and those requests come from an allowed IP. The page
  can't read the replies, but it could create an endpoint or change a blacklist.
  This matters if you browse hostile sites during an engagement. Use a separate
  browser profile or machine that isn't on the list.

## Turn it on

Set both variables in `.env`:

```ini
IP_ALLOWLIST_MODE=1
IP_ALLOWLIST=203.0.113.10,198.51.100.0/24,2001:db8:12::/48
```

Then run:

```bash
./a51 setup
```

Setup deploys the dashboard and Autopilot with the IP check, asks Cloudflare
whether both really have it, and only then deletes the Access application, its
policy and the operator email list. If anything goes wrong before that point,
Access stays where it is.

Your operators and their key hashes stay in the database. Nothing in this mode
deletes them.

Agents don't need a key any more. If one still sends its old key, it is ignored,
so you don't have to register anything again.

## Change the list

Edit `IP_ALLOWLIST` and deploy the two Workers that use it:

```bash
./a51 deploy autopilot
```

```bash
./a51 deploy dashboard
```

## Turn it off

Clear `IP_ALLOWLIST_MODE` in `.env` and run `./a51 setup` again. This time
it goes the other way round. Access is put back first, using the operators in the
database. Once the dashboard's address shows the Access login, the Workers are
deployed without the IP check. Old Autopilot keys work again straight away.

If Access takes too long to appear, setup leaves the IP check in place and exits
with `2`. Wait a minute and run it again.

The Access application is created fresh, so anything you had changed on it by hand
in the Cloudflare dashboard is not restored.

## What gets refused

The check runs before any other code in both Workers, and it covers every path,
including the dashboard's own HTML, scripts and styles. A refusal is always a
`403` with this body, on the MCP endpoint too:

```json
{"error":"Forbidden","reason":"source_ip_not_allowed"}
```

When in doubt, the answer is no:

| Situation | Result |
|---|---|
| The IP is not on the list | `403` |
| `IP_ALLOWLIST` is empty or missing | `403` for everyone, and an error in the logs |
| One entry on the list is wrong | `403` for everyone, and an error in the logs. The rest of the list is not used |
| An entry ends in `/0` | Counts as wrong, because it would let the whole internet in |
| `IP_ALLOWLIST_MODE` is something like `yes` | `403` for everyone, and an error in the logs |
| `CF-Connecting-IP` is missing or unreadable | `403` |
| The check itself throws | `403` |

You are unlikely to meet the configuration errors on a live deployment, because
`./a51 setup` and `./a51 deploy` refuse to upload settings that don't parse.

The address comes from `CF-Connecting-IP`, which Cloudflare sets itself.
`X-Forwarded-For` and similar headers are never looked at.

## Commands that change

| Command | In this mode |
|---|---|
| `./a51 users add`, `remove`, `rotate-key`, `sync` | Stop with an error that says the instance is in IP allowlist mode |
| `./a51 users list` | Still works, and says the operators aren't being used |
| `./a51 deploy` | Works, unless you changed the mode in `.env` and haven't run `setup` yet |
| `./a51 doctor` | Checks the allowlist, both Workers and that Access is gone. It works from any machine, on the list or not |
| `./a51 status` | Shows the mode and the list |

No HTTP route or MCP tool creates users or keys, so there is nothing to block
there.

## Uptime monitoring

AREA 51 has no health check route, so nothing is exempt from the IP check. Add
your monitor's IP to the list, or have it expect a `403` with the body above,
which does at least show that the Worker is up.

## Reading the logs

These lines are the only access record you have in this mode:

| Event | Level | When |
|---|---|---|
| `ip_allowlist_denied` | warning | Every refusal, with `ip`, `path`, `method`, `worker` and `reason` |
| `ip_allowlist_allowed` | debug | Every request that got through, with the same fields |
| `ip_allowlist_error` | error | The settings can't be used, so everyone is being refused |

`reason` is one of `not_listed`, `bad_config`, `missing_ip`, `unreadable_ip`,
`check_failed`, `listed` or `dev_override`. Query strings are left out. To watch
them live:

```bash
npx wrangler tail area51-dashboard
```

Cloudflare only keeps Workers Logs for a few days. If you need the record for
longer, send the logs somewhere else.

## Local development

The CLI has no dev server, but if you run `wrangler dev` yourself, put the
variables in a `.dev.vars` file next to the Worker's `wrangler.toml`. Current
versions of wrangler fill in `CF-Connecting-IP` with your loopback address, so
adding `127.0.0.1,::1` to the list there is usually enough.

If your setup sends no such header, requests are refused. To allow them, add this
to `.dev.vars`:

```ini
IP_ALLOWLIST_DEV_ALLOW_MISSING_IP=1
```

It covers a missing header and nothing else. A wrong IP or a broken list is still
refused. The CLI never sends it to Cloudflare, and stops if it finds it in `.env`
while the mode is on.
