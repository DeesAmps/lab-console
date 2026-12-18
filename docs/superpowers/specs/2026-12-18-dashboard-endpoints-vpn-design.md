# Dashboard home screen, several endpoints, and VPN controls

## Intent

Lab console opens on a wall of terminals today. The owner wants the first screen to answer
"what is everything doing right now?" at a glance: how loaded each machine is, which
Hugging Face endpoints are costing money, and which VPN server lab-vm is leaving through.
Terminals stay, but are opened from the dashboard when wanted. Two routine chores move from
typed commands to buttons: starting and pausing endpoints, and swapping lab-vm's VPN server.

This is a personal tool for one person on one PC. It is built in three stages, each usable
by itself: **1. endpoints list, 2. dashboard with monitors, 3. VPN controls.** Stage 1
includes the Dashboard tab itself, holding only the Endpoints card, and the change to
open on it; stage 2 adds the machine cards; stage 3 adds the VPN row.

## Goals

- A Dashboard tab that is the home screen: a card per machine with live figures and short
  history graphs, an endpoints card, and (on lab-vm) VPN controls.
- Start and Pause for every configured endpoint, with the hourly price in view before
  anything is started.
- One-click VPN server swap on lab-vm, using the existing `vpn.sh`, with the result shown.
- Nothing installed on the machines. No new npm dependency, no build step.
- Keep the security posture: every new route needs the run cookie, every action also
  needs the same-page check, and no text from the page ever reaches a shell.

## Non-goals

- Long-term history, alerts or notifications. History is about ten minutes, in memory.
- Per-process figures (that is what `htop` in a terminal is for).
- Creating, deleting or resizing endpoints.
- Turning the VPN on or off, or editing its server list.
- Auto-pausing endpoints after idle time (a possible later addition).

## Anti-goals

- Starting an endpoint by a stray click. One of them costs $11/h.
- Any way for the page to run `vpn.sh up`, `vpn.sh down`, or anything that takes `wg0`
  down: with the kill switch that cuts the VM off from the internet.
- Printing, copying or logging the WireGuard `.conf` files or their contents.
- Monitoring that noticeably loads the machines or fills their login logs.

## Approaches

For collecting machine figures:

1. **Read them over the SSH access the app already has (chosen).** The server keeps one
   connection per machine and runs one fixed read-only command every few seconds. Nothing
   to install, works under lab-vm's kill switch (lab subnet only), reuses key and host-key
   handling. Chosen by the designer; the owner did not object.
2. **A monitoring agent on each machine** (netdata, node_exporter). Richer figures, but
   two more services to maintain, new ports, and extra software on the red-team VM.
3. **A fresh SSH connection per page request.** Least code, but slow and noisy in
   `auth.log`.

Graphs are drawn by the page itself (inline SVG), not a chart library: the app has no
build step and a strict content policy, and sparklines are a few lines of code.

Endpoints come from two places, both asked for by the owner: the list in `config.json`
(the brief), which carries prices and labels, and discovery of anything else in the same
Hugging Face namespaces, so a newly created endpoint appears without a config edit.

## Design

### What you see

```
┌ Lab console ──────────────────────────────────────────────────────┐
│ [Dashboard] [gpu-host ● ×] [lab-vm ● ×] [+]   [Files]  ● $2.50/h  │
├───────────────────────────────────────────────────────────────────┤
│ ┌ gpu-host ● ──────────────┐ ┌ lab-vm ● ────────────────────────┐ │
│ │ CPU   34%  ▂▃▅▃▂▄▆▃      │ │ CPU    8%  ▁▁▂▁▁▁▂▁              │ │
│ │ MEM   11 / 32 GB ▅▅▅▆▆   │ │ MEM   1.2 / 4 GB ▃▃▃▃▃           │ │
│ │ DISK  61% of 500 GB      │ │ DISK  40% of 60 GB               │ │
│ │ NET   ↓ 2.0  ↑ 0.3 MB/s  │ │ NET   ↓ 0.1  ↑ 0.0 MB/s          │ │
│ │ GPU   78%  19/24 GB 71°C │ │ VPN   us-lax · 203.0.113.237   │ │
│ │ up 12 d · load 1.2       │ │       [us-chi ▾] [Switch] [Random]│ │
│ │ [Terminal] [Files]       │ │ [Terminal] [Files]               │ │
│ └──────────────────────────┘ └──────────────────────────────────┘ │
│ ┌ Endpoints ───────────────────────── spending now: $2.50/h ────┐ │
│ │ ● small-model      ready                   $2.50/h   [Pause]  │ │
│ │ ◐ large-model-e…   initializing · 6 min    $11.00/h  [Pause]  │ │
│ └───────────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────┘
```

- **Dashboard** is a fixed first tab that cannot be closed. The page opens on it and no
  longer opens a terminal per machine at start.
- **Terminal** on a card selects that machine's existing terminal tab, or opens one if
  there is none. `+` still opens extra sessions. **Files** does the same and then opens
  the Files panel. The Files header button is disabled while the Dashboard is showing.
- A machine that cannot be reached shows a grey card saying so and when it was last
  seen; its figures are not shown stale as if current.
- The GPU row appears only when the machine reports one (one row per GPU). The VPN row
  appears only on a machine with `vpn` configured.
- The header's old single-endpoint strip becomes a compact total, visible on every tab:
  a dot and "$X/h" when anything is billing, "endpoints idle" when not. Clicking it goes
  to the Dashboard. A forgotten GPU is therefore visible from inside a terminal too.

### Stage 1: endpoints

**Config.** `endpoints: [ { namespace, name, tokenFile, pricePerHour, label? } ]`. The old
single `endpoint` object is still accepted and treated as a one-item list; giving both is
an error. Names must be unique. `checkConfig` returns `endpoints` (possibly empty).
Optional `discoverEndpoints` (default `true`) turns discovery off.

**Discovery.** For each distinct namespace and token file among the configured
endpoints, the server lists that namespace's endpoints
(`GET https://api.endpoints.huggingface.cloud/v2/endpoint/<namespace>`) once a minute and
when the page asks for a reload. Endpoints not in `config.json` are added after the
configured ones, sorted by name, marked `discovered: true`. One list call also supplies
the status of the configured endpoints in that namespace, so status costs one request
per namespace rather than one per endpoint. An endpoint in the config that the account
no longer has is shown as "not found". If a list call fails, configured endpoints fall
back to their individual status calls and discovered ones keep their last known rows,
marked stale. With no endpoints configured there is no namespace to ask, so nothing is
discovered.

A discovered endpoint has no price in the config. If the API's answer carries an hourly
price, use it; otherwise its price is unknown: it is left out of "spending now", the
total gains a "+ unpriced" mark while it is billing, and its row carries a hint to add
it to `config.json`. It can be started and paused like the others.

**Server.** One `Endpoint` object per entry (`lib/endpoint.js` gains `label`).
`GET /api/state` returns `endpoints: [...]` in config order instead of `endpoint`; each
item is what `summarise` returns today plus `label` and `since` (when the server first
saw the current state, kept in memory, so the page can show "initializing · 6 min"). A
failing status call yields that one endpoint as `unknown` with the message; the others
are unaffected. Statuses are fetched in parallel.
`POST /api/endpoint/<name>/(pause|resume)` replaces the old route; `<name>` must match a
configured endpoint or one in the latest discovery result, else 404. If two namespaces
hold the same name, the configured one wins and the other is shown but cannot be acted on. Same cookie and same-page checks as now.

**Page.** One row per endpoint: state dot, label (or name), state in plain words,
price, one button.

| API state | Shown as | Button |
|---|---|---|
| `running` | **ready** (green) | Pause |
| `initializing`, `pending`, `updating` | **initializing** · N min (amber) | Pause |
| `paused` | **paused** (grey) | **Start · $X/h** |
| `scaledToZero` | **asleep**, wakes on the next request (grey) | Pause |
| `failed` | **failed**, with the API's message (red) | none |
| status call failed, or the endpoint is not found | **offline**, with the reason (red) | none |

The status is a coloured badge on each row, in these words (the owner asked for ready,
initializing, paused and offline; asleep and failed are the designer's additions so those
two cases are not mislabelled). The header total's dot is green when everything billing
is ready and amber while anything is initializing.

Start always asks first, in a dialog built like the paste dialog: "Start
large-model-e…? It costs $11.00 an hour until you pause it." For an unpriced endpoint:
"Its price is not known here: check it on Hugging Face first." Cancel has the focus. Pause
does not ask. While a request is in flight the row's button is disabled; state is polled
every 15 s as now, and every 5 s while any endpoint is initializing.
"Spending now" is the sum of `pricePerHour` over endpoints whose state is billing.

### Stage 2: dashboard and monitors

**`lib/monitor.js`.** For each machine: one SSH connection made with `sshOptions`
(same key and pinned host key as terminals), kept open, re-made with a backoff (5 s
growing to 60 s) when it drops. Every 5 s it runs one fixed command with `exec` and
parses the output. The command is a constant in the source, wrapped in `sh -c '…'` so it
does not depend on the user's login shell; nothing from the config or the page is put
into it. It reads, separated by marker lines:

- `/proc/stat` first line (CPU), `/proc/meminfo`, `/proc/loadavg`, `/proc/uptime`
- `/proc/net/dev`
- `df -P -B1 /`
- `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu
  --format=csv,noheader,nounits`, with errors discarded so a machine without it simply
  yields no GPU rows

From two consecutive samples the monitor derives CPU percent and network bytes per second
(all interfaces except `lo`). Memory used is `MemTotal - MemAvailable`. A sample that
does not arrive within 4 s is skipped, not queued. It keeps the last 120 samples per
machine (ten minutes). Sampling starts with the server and stops when it closes.
Both machines run Ubuntu (confirmed by the owner). A machine whose answer has no usable `/proc`
figures gets a card with its up/down state, the Terminal and Files buttons, and
"figures are not available for this machine"; there is no second parser.
Parsing is a pure function of the command's text, so it is unit-tested without SSH.

**API.** `GET /api/metrics` (cookie required) returns, per machine: `up`, `lastSeen`,
the latest figures, and history arrays for CPU, memory, network down/up and each GPU's
utilisation. `GET /api/state` keeps its `hosts[].up`, now true when the monitor is
connected, falling back to the existing TCP check when it is not.

**Page.** The Dashboard pane fetches `/api/metrics` every 5 s while it is the visible
tab and the browser tab is not hidden, and not otherwise. Each graphed figure is the
current value plus an inline-SVG sparkline of its history. Values use fixed-width digits
so the cards do not jitter. A figure at or above 90% (CPU, memory, disk, GPU memory) is
drawn in the warning colour; GPU temperature at or above 85 °C likewise.

### Stage 3: VPN controls

**Config.** A machine opts in with `"vpn": { "script": "/home/lab/vpn/vpn.sh" }`.
`script` must be an absolute path made only of `[A-Za-z0-9._/-]`; anything else fails
config validation. No machine has VPN controls without it.

**`lib/vpn.js`.** Runs the script over a non-interactive SSH `exec` on that machine,
as the configured user (the script calls `sudo` itself). It can form exactly these
commands and no others:

| Call | Command | Timeout |
|---|---|---|
| list | `<script> list` | 10 s |
| exit IP | `<script> ip` | 10 s |
| status | `<script> status` | 10 s |
| rotate | `<script> rotate` or `<script> rotate <name>` | 60 s |

A rotate must not be cut short half-way (between swapping the peer and rewriting the
firewall rule and the persisted files), so it is never killed and never depends on the
connection staying up. It is run in one fixed wrapper: the script's output goes to a
log file in the user's home on the machine (`~/.cache/lab-console/vpn-rotate.log`,
overwritten each time), then the wrapper prints that log and exits with the script's
exit code. If the console is closed or the connection drops mid-switch, the script
still finishes on the machine. The other three calls are run plainly.

`<name>` must match `^[a-z0-9-]{1,32}$` **and** be one of the names in a `list` run
just before; otherwise the request is refused and nothing is executed. There is no code
path that sends `up` or `down`.

Parsing: `list` gives one server per line, name in the first column, the active one
marked by a leading `* `. `rotate` success is exit code 0; the last
`egress IP: OLD -> NEW  (name)` line gives the result. Exit 0 with "already the active
server" is reported as "already on <name>"; an extra `IP did not change` line is passed
on as a note. Exit 1 is a failure and the script's `[!]` line is shown as the reason. A
timeout is a failure; the server then runs `status` and includes its `egress IP` line (or
the fact that it too failed) in the answer. `status` output is otherwise not shown.

One rotate at a time per machine: a second request while one runs gets 409 and the page
says a switch is already under way. The lock is held until the remote command has
really ended. If the connection is lost or the 60 s pass first, the lock stays for a
further 60 s before a new switch is allowed, and the page says the outcome is unknown
and shows what `status` reports.

Outcomes of rotate, from the owner's brief:

| Exit | Output contains | Meaning |
|---|---|---|
| 0 | `[*] egress IP: OLD -> NEW  (name)` | switched |
| 0 | `<name> is already the active server` | nothing done |
| 0 | also `[!] IP did not change` | switched server, same exit IP |
| 1 | `no such config: <name>` | bad name |
| 1 | `[!] could not resolve <host>; tunnel left unchanged` | nothing changed |
| 1 | `[!] no connectivity through <name>; going back to the previous server` | reverted |
| 1 | `[!] <name>.conf uses a different key pair` | refused |

`list` output looks like this (`ip` prints the exit IP alone; `status` ends with an
`egress IP: x.x.x.x` line):

```
  ca-mon  ca-mon.vpn.example.net:51820
* ca-van  ca-van.vpn.example.net:51820  (active)
```

**API.** `GET /api/vpn?host=<id>` returns `{ servers: [names], active, ip }` (cookie).
`POST /api/vpn/rotate` with `{ host, name? }` (cookie and same-page check) returns
`{ ok, from, to, name, note }` or `{ ok: false, error, status }`. A machine without
`vpn` configured gets 404 from both.

**Page.** The VPN row shows the active server and exit IP, a list of the other servers
with **Switch**, and **Random**. Either asks first: "Switch lab-vm's VPN to us-chi?
Running scans and sessions on lab-vm may see dropped connections." Cancel has the focus.
While it runs the row shows "switching…" with both buttons disabled (up to a minute);
then the new server and IP, or the reason it failed. The server list and exit IP are
fetched when the Dashboard is shown, after each switch, and every 60 s while the
Dashboard is visible; not every 5 s, because `ip` takes 1 to 3 seconds.

SSH between this PC and lab-vm runs over the lab subnet, which the kill switch allows,
so open lab-vm terminals are expected to survive a switch.

### Tests

As now, tests contact nothing outside this computer.

- Config: `endpoints` list, the old `endpoint` key, both together, duplicate names; `vpn.script`
  accepted and rejected forms.
- Endpoints: discovery merge (configured first, discovered after, vanished one "not found",
  failed list call), unpriced totals, per-name routes, unknown name is 404, one failing endpoint does not hide
  the others, cookie and same-page refusals.
- Monitor: the parser on captured sample text (with and without a GPU, with garbage),
  CPU and network rates from two samples, history capped at 120.
- VPN: `list` and `rotate` output parsing for every outcome in the brief's table; a name
  not in the list or with other characters is refused without running anything; a second
  rotate gets 409; routes refuse without cookie or from another origin. The SSH `exec`
  is injected as a function so tests supply canned output.

### Docs

README: the picture and "What it does", a Dashboard section, endpoints (several, Start
asks first), VPN controls and what they will not do, new config fields, new files in the
layout table. `config.example.json`: `endpoints` list and a `vpn` example.
`package.json` description.

## Facts from the owner's brief

- lab-vm: Ubuntu 24.04, user `lab` with passwordless sudo, script at
  `/home/lab/vpn/vpn.sh`. A commercial VPN over WireGuard (`wg-quick@wg0`), with an
  always-on nftables kill switch. `rotate` swaps the peer in place and never takes `wg0`
  down. The script has no locking. Twelve server configs; they hold the private key.
- Endpoints, both under namespace `my-namespace` with the token file already configured:
  `small-model` ($2.50/h) and `large-model-endpoint` ($11.00/h; a cold start
  pulls about 224 GiB and can take many minutes).
- A paused endpoint must be resumed; a `scaledToZero` one wakes on the next request.

## Calls made by the designer (not decided by the owner)

- Which figures are shown, and the card layout above. The owner saw a sketch and did not
  comment on it.
- The page opens on the Dashboard and no longer opens a terminal per machine at start.
- Sampling every 5 s for the whole time the server runs; ten minutes of history.
- Start always asks, whatever the price; Pause never asks.
- Discovery covers the namespaces of configured endpoints, refreshes once a minute, and
  lets a discovered endpoint be started without a config entry (after the unpriced warning).
- `scaledToZero` offers Pause rather than Start; `failed` offers no button.
- The header shows a spending total in place of the single-endpoint control.
- VPN controls are switched on per machine in `config.json`, with the script path there.
- The exit IP refreshes every 60 s rather than with the other figures.
- The warning thresholds (90%, 85 °C).
- A switch is run through a wrapper that logs to a file on lab-vm so it always finishes,
  and is never killed on timeout.

## Left to the builder

- The marker format of the sample command, wire shapes beyond what is stated, backoff
  details, sparkline size and styling within the existing dark look, card widths and how
  cards wrap on a narrow window, exact wording of messages.
