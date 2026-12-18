# Dashboard, Endpoints and VPN Controls Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a Dashboard the home screen of Lab console, with a card per machine showing live figures, Start/Pause for every Hugging Face endpoint (configured or discovered), and VPN server switching on lab-vm.

**Architecture:** The server gains three small modules: an endpoint registry that merges `config.json` with a per-namespace list call, a shared "run one command over a kept SSH connection" helper, and on top of that helper a monitor (fixed sampling command, parsed in pure functions) and a VPN runner (four fixed command forms). The page gains a fixed Dashboard tab drawn by a new script, with its pure view logic in a `.cjs` file shared with the tests, as `paste.cjs` is today.

**Tech Stack:** Node 22, `ssh2`, `ws`, `node --test`, plain browser JS with inline SVG. No new dependency, no build step.

**Spec:** `docs/superpowers/specs/2026-12-18-dashboard-endpoints-vpn-design.md`. Read it before any task; it holds the screen sketch, the state table and the VPN outcome table that tasks refer to.

## Global Constraints

- No new npm dependencies. No build step.
- Every new route requires the session cookie (`hasSession`); every POST also requires `fromThisPage`. Follow the existing routes in `server.js`.
- No text from the page reaches a shell. Remote commands are built only from constants, the validated `vpn.script` path, and a server name that matched both `^[a-z0-9-]{1,32}$` and a fresh `list`.
- There is no code path that runs `vpn.sh up`, `vpn.sh down`, or anything that stops `wg0`.
- Never read, print, copy or log `/home/lab/vpn/*.conf`.
- Tokens and keys never reach the browser or a log.
- Tests contact nothing outside this computer: SSH and `fetch` are injected.
- Content-Security-Policy stays as it is (`default-src 'self'`): no inline scripts; SVG is created with DOM calls.
- Work on a branch `dashboard`, not `main`. Commit messages end with the `Co-Authored-By: Claude …` trailer only; never add a `Claude-Session:` line.
- Do not print or commit `config.json` or `known-hosts.json`.
- Sampling interval 5 s, sample timeout 4 s, history 120 samples. Endpoint discovery every 60 s. VPN: 10 s timeout for `list`/`ip`/`status`, 60 s for `rotate`.

## Review Focus

- **A `/proc` answer that is cut off, empty or garbage** (connection dropped mid-sample): the card shows "figures are not available", the server does not throw, and the next good sample recovers. Test in Task 4.
- **First sample, or counters that went backwards** (reboot): CPU and network rates are `null`, not negative or `NaN`. Test in Task 4.
- **An endpoint name with characters that matter in a URL or in HTML** (`a/b`, `<x>`): route matching uses the decoded name against the known set; the page uses `textContent` only. Test in Task 2.
- **Double click on Start, or on Switch**: one request is sent; the second is refused (button disabled; VPN also 409 on the server). Test in Task 6 (server) and manual check in Tasks 3 and 7.
- **Hugging Face unreachable or the token file missing**: rows show offline with the reason, the rest of the Dashboard still works, no token in the message. Test in Task 2.

## File Structure

| File | Responsibility |
|---|---|
| `lib/config.js` (modify) | `endpoints` list, `discoverEndpoints`, `hosts[].vpn` |
| `lib/endpoint.js` (modify) | `Endpoint` (one), new `Endpoints` (registry + discovery) |
| `lib/remote.js` (create) | One kept SSH connection per machine; `exec` a command with a timeout |
| `lib/monitor.js` (create) | The sampling command, its parser, rates, history |
| `lib/vpn.js` (create) | The four `vpn.sh` calls, output parsing, the rotate lock |
| `server.js` (modify) | New routes, wiring |
| `public/dash.cjs` (create) | Pure view logic shared with tests: endpoint rows, totals, formatting, sparkline points |
| `public/dashboard.js` (create) | Draws the Dashboard pane; polling; dialogs |
| `public/app.js`, `index.html`, `app.css` (modify) | Fixed Dashboard tab, header total, hooks for the dashboard script |
| `test/units.test.js`, `test/server.test.js` (modify) | As listed per task |

---

## Stage 1: endpoints

### Task 1: Config accepts several endpoints and VPN opt-in

**Files:** Modify `lib/config.js`, `config.example.json`. Test: `test/units.test.js`.

**Interfaces:**
- Produces: `checkConfig(raw)` returns `{ port, hosts, endpoints, discoverEndpoints, downloads }`.
  - `endpoints`: array of `{ namespace, name, tokenFile, pricePerHour: number|null, label: string }` (`label` defaults to `name`). The `endpoint` key is no longer returned.
  - `discoverEndpoints`: boolean, default `true`.
  - each host gains `vpn: { script: string } | null`.

- [ ] **Step 1: Write the failing tests**

```js
test('config: several endpoints, and the old single key still loads', () => {
  const base = { hosts: [{ id: 'a', host: 'h', username: 'u', keyFile: 'k' }] };
  const e = { namespace: 'me', name: 'm1', tokenFile: '~/t', pricePerHour: 2.5 };
  assert.deepEqual(checkConfig(base).endpoints, []);
  assert.equal(checkConfig(base).discoverEndpoints, true);
  const old = checkConfig({ ...base, endpoint: e });
  assert.equal(old.endpoints.length, 1);
  assert.equal(old.endpoints[0].label, 'm1');
  assert.equal(old.endpoint, undefined);
  const many = checkConfig({ ...base, endpoints: [e, { ...e, name: 'm2', label: 'Big', pricePerHour: undefined }], discoverEndpoints: false });
  assert.deepEqual(many.endpoints.map((x) => [x.name, x.label, x.pricePerHour]), [['m1', 'm1', 2.5], ['m2', 'Big', null]]);
  assert.equal(many.discoverEndpoints, false);
  assert.throws(() => checkConfig({ ...base, endpoint: e, endpoints: [e] }), /endpoint.*endpoints|both/i);
  assert.throws(() => checkConfig({ ...base, endpoints: [e, e] }), /twice/);
  assert.throws(() => checkConfig({ ...base, endpoints: [{ ...e, name: '' }] }), /endpoints\[0\]\.name/);
  assert.throws(() => checkConfig({ ...base, endpoints: {} }), /endpoints/);
});

test('config: vpn is off unless a safe absolute script path is given', () => {
  const host = { id: 'a', host: 'h', username: 'u', keyFile: 'k' };
  assert.equal(checkConfig({ hosts: [host] }).hosts[0].vpn, null);
  assert.deepEqual(checkConfig({ hosts: [{ ...host, vpn: { script: '/home/lab/vpn/vpn.sh' } }] }).hosts[0].vpn, { script: '/home/lab/vpn/vpn.sh' });
  for (const script of ['vpn.sh', '~/vpn.sh', '/a b/vpn.sh', '/a/vpn.sh; rm -rf /', '/a/$(x)', '/a/../b', '', 7]) {
    assert.throws(() => checkConfig({ hosts: [{ ...host, vpn: { script } }] }), /vpn\.script/, String(script));
  }
});
```

- [ ] **Step 2: Run `npm test`.** Expected: the two new tests fail; update the existing `config:` tests that read `.endpoint` so they read `.endpoints`.
- [ ] **Step 3: Implement in `checkConfig`.** `vpn.script` must match `^\/[A-Za-z0-9._\/-]+$` and contain no `..` segment. Error messages name the field as the tests expect.
- [ ] **Step 4: Update `config.example.json`:** replace `endpoint` with an `endpoints` list of two entries (one with `label`), and add `"vpn": { "script": "/home/lab/vpn/vpn.sh" }` to the `lab-vm` host.
- [ ] **Step 5: Run `npm test`.** Expected: PASS. (`server.js` still reads `config.endpoint`; it now gets `undefined` and builds no endpoint. Task 2 fixes that.)
- [ ] **Step 6: Commit** `Config: several endpoints and a VPN opt-in per machine`.

### Task 2: Endpoint registry with discovery, and its routes

**Files:** Modify `lib/endpoint.js`, `server.js`. Test: `test/units.test.js`, `test/server.test.js`.

**Interfaces:**
- Consumes: `config.endpoints`, `config.discoverEndpoints` (Task 1).
- Produces, in `lib/endpoint.js`:
  - `Endpoint` unchanged apart from carrying `label`; `summarise(body)` now also returns `label`.
  - `class Endpoints { constructor(config, fetchImpl = fetch, now = Date.now) }`
  - `async all(): Promise<Row[]>`: configured endpoints in config order, then discovered ones by name.
  - `async act(name: string, action: 'pause'|'resume'): Promise<Row>`: throws `Error` with `.code = 'unknown'` when `name` is not actionable.
  - `Row = { name, label, namespace, state, message, billing, pricePerHour: number|null, discovered: boolean, stale: boolean, since: number, actionable: boolean }`. `state` is the API's state, or `'offline'` when its status could not be read or the account no longer has it (`message` says which: `"Hugging Face answered 401"`, `"not found in this account"`).
- Produces, in `server.js`: `createApp(config, { endpoints, … })` replaces the `endpoint` option; `GET /api/state` returns `{ hosts, endpoints: Row[] }`; `POST /api/endpoint/<name>/(pause|resume)` returns the `Row` or 404 `{ error }` / 502 `{ error }`. `GET /api/state?fresh=1` forces a new discovery call.

Behaviour to build (spec section "Stage 1: endpoints"):
- For each distinct `(namespace, tokenFile)` among configured endpoints, `GET https://api.endpoints.huggingface.cloud/v2/endpoint/<namespace>` at most once per 60 s (cached; `fresh` bypasses). The answer is `{ items: [...] }`; accept a bare array too. Each item has `name` and `status.state` / `status.message`, the same body shape `summarise` reads today.
- With `discoverEndpoints: false`, or when a list call fails, configured endpoints use their own `status()` call; on a failed list, previously discovered rows are kept with `stale: true`.
- `since` is the time this process first saw the row's current `state`; it resets when the state changes.
- `billing` is true for `running`, `initializing`, `pending`, `updating`, as now.
- If the list item carries an hourly price use it for a discovered row, otherwise `pricePerHour: null`. Do not guess a field name: check a real list response's keys with the owner's token only if the owner agrees; otherwise leave `null`.
- A name present in two namespaces: the configured one is `actionable`, the other is listed with `actionable: false`.

- [ ] **Step 1: Write the failing unit tests** (a fake `fetchImpl` that records URLs and returns canned bodies; a temp token file as the existing endpoint tests do):

```js
test('endpoints: configured first, discovered after, one list call per namespace', async () => { /*
  config: m2 then m1 under "me"; list returns m1 running, m2 paused, zeta paused, alpha running.
  all() names  -> ['m2','m1','alpha','zeta'];  discovered -> [false,false,true,true]
  alpha.pricePerHour === null, alpha.billing === true
  exactly one fetch, to .../v2/endpoint/me ; a second all() within 60 s makes no fetch */ });
test('endpoints: one that the account no longer has is offline, "not found"', async () => {});
test('endpoints: a failed list call falls back to single status calls and keeps discovered rows as stale', async () => {});
test('endpoints: a failure never carries the token', async () => { /* 401 -> every row offline, JSON.stringify(rows) has no token text */ });
test('endpoints: since moves only when the state changes', async () => { /* injected now() */ });
test('endpoints: act refuses a name it does not know', async () => {
  await assert.rejects(eps.act('nope', 'resume'), (e) => e.code === 'unknown');
  await assert.rejects(eps.act('a/b', 'resume'), (e) => e.code === 'unknown');
});
test('endpoints: act on a discovered name posts to that endpoint and returns its row', async () => { /* POST .../me/zeta/resume */ });
```

Write each body out in full with `assert` calls for the values in its comment.

- [ ] **Step 2: Run `npm test`.** Expected: FAIL, `Endpoints` is not exported.
- [ ] **Step 3: Implement `Endpoints`.**
- [ ] **Step 4: Write the failing server tests.** Change `start(t)` to pass a fake `endpoints` object (`all`, `act`) instead of `endpoint`.

```js
test('endpoint actions: by name, from this page only', async (t) => {
  // POST /api/endpoint/model/pause with cookie + Origin of the page -> 200, calls has ['model','pause']
  // same without Origin/Referer of the page -> 403 ; without cookie -> 403
  // POST /api/endpoint/nope/pause -> 404 { error }
  // POST /api/endpoint/model/delete -> 404
  // POST /api/endpoint/a%2Fb/resume -> 404 (decoded name is checked, nothing is called)
});
test('state lists every endpoint', async (t) => { /* GET /api/state -> body.endpoints is the fake's array; body.endpoint === undefined */ });
```

- [ ] **Step 5: Implement the routes and wiring in `server.js`** (`new Endpoints(config)` when started directly; `null`-safe when `config.endpoints` is empty: `all()` returns `[]`). An `act` error with `code === 'unknown'` is 404, any other is 502.
- [ ] **Step 6: Run `npm test`.** Expected: PASS.
- [ ] **Step 7: Commit** `Endpoints: several, discovered per namespace, acted on by name`.

### Task 3: Dashboard tab with the Endpoints card

**Files:** Create `public/dash.cjs`, `public/dashboard.js`. Modify `public/app.js`, `public/index.html`, `public/app.css`, `server.js` (serve `/dash.js` and `/dashboard.js`), `README.md`, `package.json` (description). Test: `test/units.test.js`.

**Interfaces:**
- Consumes: `GET /api/state` → `endpoints: Row[]`; `POST /api/endpoint/<name>/(pause|resume)` (Task 2).
- Produces, in `public/dash.cjs` (same dual browser/CommonJS wrapper as `paste.cjs`, global `LabDash`):
  - `endpointView(row, now) → { badge: 'ready'|'initializing'|'paused'|'asleep'|'failed'|'offline', tone: 'ok'|'wait'|'idle'|'bad', detail: string, price: string, action: 'resume'|'pause'|null, button: string }`
  - `spending(rows) → { perHour: number, unpriced: boolean, tone: 'ok'|'wait'|'idle', text: string }`
  - `startQuestion(row) → string`
  - `minutes(ms) → string` (`"under a minute"`, `"1 min"`, `"6 min"`, `"1 h 5 min"`)
- Produces, in `public/app.js`, a global `LabConsole = { el, toast, hosts(), openTerminal(hostId), openFiles(hostId), onShow(fn) }` that `dashboard.js` uses; `openTerminal` selects that machine's existing tab or opens one. `onShow(fn)` calls `fn(visible)` whenever the Dashboard tab is shown or hidden.

Exact values from the spec's state table:

| `row.state` | badge / tone | detail | action / button |
|---|---|---|---|
| `running` | ready / ok | `""` | pause / `Pause` |
| `initializing`, `pending`, `updating` | initializing / wait | `minutes(now - since)` | pause / `Pause` |
| `paused` | paused / idle | `""` | resume / `Start · $11.00/h` (or `Start` when unpriced) |
| `scaledToZero` | asleep / idle | `wakes on the next request` | pause / `Pause` |
| `failed` | failed / bad | `row.message` | none |
| `offline`, anything else | offline / bad | `row.message` | none |

`action` is `null` whenever `row.actionable` is false. `price` is `"$2.50/h"` or `"price not set"`.
`startQuestion`: `Start <label>? It costs $11.00 an hour until you pause it.` or, unpriced, `Start <label>? Its price is not known here: check it on Hugging Face first.`
`spending.text`: `"$13.50/h"`, `"$2.50/h + unpriced"`, or `"endpoints idle"`; tone `wait` if any billing row is initializing, `ok` if any is billing, else `idle`.

- [ ] **Step 1: Write the failing unit tests** for the four functions: one assertion per row of the table above, `actionable: false`, both `startQuestion` wordings, the three `spending.text` forms, and `minutes` at 0, 59 999, 60 000, 6·60 000 and 65·60 000 ms.
- [ ] **Step 2: Run `npm test`.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement `public/dash.cjs`.**
- [ ] **Step 4: Run `npm test`.** Expected: PASS.
- [ ] **Step 5: Build the page.**
  - `index.html`: remove `#endpoint` and its children; add `<button id="spend" type="button">` in the header; add `<section id="dashboard" class="pane">` inside `#terminals`; add a `<dialog id="ask-dialog">` shaped like `#paste-dialog` (title, text, Cancel, confirm button); load `/dash.js` and `/dashboard.js` after `/app.js`.
  - `app.js`: a fixed first tab "Dashboard" with no close control; `select(null)` shows it; remove `renderEndpoint`, the `epButton` handler and the auto-open of one terminal per machine at start; the page starts on the Dashboard; `showEmpty` is no longer needed; `#files-button` is disabled while the Dashboard shows; export `LabConsole`.
  - `dashboard.js`: draws the Endpoints card from `state.endpoints` (label, badge, detail, price, button; a "new" mark and "add it to config.json to set its price" hint on discovered rows; "stale" mark), the card heading total and `#spend` from `spending()`. `#spend` click selects the Dashboard. Start opens `#ask-dialog` with `startQuestion(row)` and Cancel focused; Pause sends at once. The row's button is disabled while its request is in flight. Poll `/api/state` every 15 s, every 5 s while any row is initializing; a ⟳ control on the card fetches `/api/state?fresh=1`. All text through `textContent`.
  - `app.css`: cards, badges (`ok` green, `wait` amber, `idle` grey, `bad` red) in the existing dark palette.
- [ ] **Step 6: Verify by hand.** Run `npm start` with the real `config.json`. Expected: the page opens on the Dashboard with no terminals; both endpoints listed (both were paused when the spec was written) with `Start · $2.50/h` and `Start · $11.00/h`; pressing Start shows the question with Cancel focused, and **Cancel is pressed: do not start a real endpoint**; `+` still opens terminals and Files works in a terminal tab. Report what was seen.
- [ ] **Step 7: README.** Update the picture, "What it does", a short "Dashboard" and "Endpoints" section (several, discovered, Start asks first, status words), the `endpoints` / `discoverEndpoints` config rows, the layout table. Update the `package.json` description.
- [ ] **Step 8: Commit** `Dashboard home screen with Start and Pause for every endpoint`.

---

## Stage 2: monitors

### Task 4: Run commands over a kept connection, and sample a machine

**Files:** Create `lib/remote.js`, `lib/monitor.js`. Test: `test/units.test.js`.

**Interfaces:**
- Produces, in `lib/remote.js`:
  - `class Remote { constructor(config, hostKeys, connect = defaultConnect) }`
  - `async exec(hostId, command, { timeoutMs }): Promise<{ code: number|null, stdout: string, ended: boolean }>`. `ended` is false when the timeout passed or the connection was lost before the remote command closed; the promise then resolves with what arrived so far, and **the remote command is not signalled or killed**. Rejects with a plain-words `Error` when no connection could be made.
  - `exec` also accepts `onEnd: () => void`, called once when the channel really closes (after the promise resolved, if that was late).
  - `connected(hostId): boolean`; `close()`.
  - One `ssh2` `Client` per machine, made with `sshOptions(host, hostKeys)`, reused by every `exec`. After a failed connection, a new attempt is not made until a backoff has passed: 5 s, doubling to 60 s, reset on success; `exec` during backoff rejects at once. `stdout` is capped at 1 MiB. `connect` is injectable so tests supply a fake client.
- Produces, in `lib/monitor.js`:
  - `SAMPLE_COMMAND: string` — a constant, wrapped as `sh -c '…'`, printing marker lines `@@stat`, `@@mem`, `@@load`, `@@uptime`, `@@net`, `@@df`, `@@gpu` each followed by: first line of `/proc/stat`; `/proc/meminfo`; `/proc/loadavg`; `/proc/uptime`; `/proc/net/dev`; `df -P -B1 /`; `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null`.
  - `parseSample(text) → Raw | null` — `null` when the CPU or memory part is missing or unreadable. `Raw = { cpu: { busy, total }, mem: { used, total }, load: number, uptime: number, net: { rx, tx }, disk: { used, total } | null, gpus: [{ name, util, memUsed, memTotal, temp }] }` (bytes; GPU memory converted from MiB to bytes; net sums every interface but `lo`; `mem.used = MemTotal − MemAvailable`).
  - `figures(prev: Raw|null, prevAt, raw: Raw, at) → Figures` — `{ at, cpu: number|null, mem, load, uptime, net: { down: number|null, up: number|null }, disk, gpus }`; `cpu` is a percentage 0–100 and `net` bytes per second, each `null` when there is no previous sample or a counter went backwards.
  - `class Monitor { constructor(config, remote, { intervalMs = 5000, timeoutMs = 4000, keep = 120, now = Date.now } = {}) }`, `start()`, `stop()`, `async tick()` (one round over all machines; exposed for tests), `snapshot() → { [hostId]: { up: boolean, lastSeen: number|null, available: boolean, latest: Figures|null, history: { at: number[], cpu: (number|null)[], mem: number[], down: (number|null)[], up: (number|null)[], gpus: number[][] } } }`. `available` is false when the last answer could not be parsed. A tick is skipped for a machine whose previous sample is still running.

- [ ] **Step 1: Write the failing tests.** Put two captured-style sample texts in the test file as constants (Ubuntu with one NVIDIA GPU; Ubuntu without `nvidia-smi`, so nothing follows `@@gpu`).

```js
test('monitor: a sample is parsed', () => {
  const raw = parseSample(WITH_GPU);
  assert.equal(raw.mem.total, 32 * 2 ** 30);          // from the constant's MemTotal
  assert.equal(raw.mem.used, raw.mem.total - AVAILABLE_BYTES);
  assert.equal(raw.gpus.length, 1);
  assert.equal(raw.gpus[0].memTotal, 24576 * 2 ** 20);
  assert.equal(raw.gpus[0].temp, 71);
  assert.equal(raw.net.rx, ETH0_RX + WG0_RX);          // lo is left out
  assert.deepEqual(parseSample(WITHOUT_GPU).gpus, []);
});
test('monitor: a cut-off or garbage answer is not a sample', () => {
  for (const text of ['', 'bash: cat: command not found', WITH_GPU.slice(0, 40), '@@stat\ncpu x y z\n@@mem\n']) assert.equal(parseSample(text), null);
});
test('monitor: rates come from two samples, and never go negative', () => {
  // prev busy 100/total 1000, now busy 150/total 1200 -> cpu 25
  // rx +2_000_000 over 2000 ms -> down 1_000_000
  // no prev -> cpu null, net null ; counters lower than prev -> null
});
test('monitor: history is capped and an unreachable machine is marked down', async () => {
  // fake remote.exec returning WITH_GPU; 125 ticks with keep 120 -> history.at.length === 120
  // then exec rejects -> snapshot().box.up === false, lastSeen unchanged, latest kept but up false
  // then exec resolves 'garbage' -> available === false
});
test('remote: one connection is reused, a timeout resolves without killing, backoff holds', async () => {
  // fake connect counting clients; two execs -> one client
  // an exec whose fake stream never closes, timeoutMs 20 -> { ended: false }, stream.signal/close never called, onEnd called when the fake later closes
  // connect that fails -> exec rejects; an immediate second exec rejects without a second connect
});
```

Fill every commented case with real assertions.

- [ ] **Step 2: Run `npm test`.** Expected: FAIL, modules not found.
- [ ] **Step 3: Implement `lib/remote.js`, then `lib/monitor.js`.**
- [ ] **Step 4: Run `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** `Monitor: sample each machine over a kept SSH connection`.

### Task 5: Metrics route and machine cards

**Files:** Modify `server.js`, `public/dash.cjs`, `public/dashboard.js`, `public/app.css`, `README.md`. Test: `test/units.test.js`, `test/server.test.js`.

**Interfaces:**
- Consumes: `Monitor.snapshot()`, `Remote` (Task 4); `LabConsole` (Task 3).
- Produces: `createApp(config, { monitor, remote, … })` (both optional; started directly, `server.js` builds one `Remote` and one `Monitor`, calls `monitor.start()`, and stops/closes both on server close). `GET /api/metrics` → `{ hosts: [{ id, label, vpn: boolean, ...snapshot[id] }] }`, cookie required; `{ hosts: [] }`-shaped entries with `up: false, latest: null` when there is no monitor. `/api/state` `hosts[].up` is `monitor.snapshot()[id].up || await reachable(...)`.
- Produces, in `dash.cjs`: `bytes(n) → "11.2 GB"`, `rate(n) → "2.0 MB/s"`, `percent(part, whole) → number`, `uptime(seconds) → "12 d"|"5 h"|"12 min"`, `sparkPoints(values, width, height, max) → string` (an SVG `points` attribute; `null` values break the line into separate runs, returned as an array of strings), `hot(kind, value) → boolean` (`cpu|mem|disk|gpumem` at ≥ 90, `temp` at ≥ 85).

- [ ] **Step 1: Write the failing tests.** Units: each formatter with two or three values, `sparkPoints([0, 50, null, 100], 100, 20, 100)` giving two runs with the expected coordinates, `hot` at 89.9 / 90 / 84 / 85. Server: `GET /api/metrics` is 403 without the cookie and returns the fake monitor's snapshot with `id`, `label`, `vpn` merged in.
- [ ] **Step 2: Run `npm test`.** Expected: FAIL.
- [ ] **Step 3: Implement the route, the wiring and the `dash.cjs` helpers.**
- [ ] **Step 4: Run `npm test`.** Expected: PASS.
- [ ] **Step 5: Draw the machine cards in `dashboard.js`** above the Endpoints card, laid out as in the spec's sketch: CPU, MEM, DISK, NET, one GPU row per GPU, uptime and load, then **Terminal** and **Files** buttons (`LabConsole.openTerminal`, `LabConsole.openFiles`). CPU, MEM, NET and GPU rows get an SVG sparkline built with `document.createElementNS`. Fetch `/api/metrics` every 5 s only while the Dashboard is the shown tab and `document.visibilityState === 'visible'` (`LabConsole.onShow`, `visibilitychange`). A machine with `up: false` gets a grey card: "not reachable · last seen <time>" or "not reachable"; `available: false` shows "figures are not available for this machine"; both keep the Terminal and Files buttons. Digits use `font-variant-numeric: tabular-nums`; a `hot` figure uses the warning colour.
- [ ] **Step 6: Verify by hand.** `npm start`. Expected: a card each for gpu-host and lab-vm filling in within 10 s, graphs growing every 5 s, a GPU row only where `nvidia-smi` answers, Terminal opening or selecting the right tab. Stop one machine's card from updating by pulling up a wrong-IP test config only if the owner agrees; otherwise report the reachable case only. Check `who`/`last` on a machine in its terminal: one monitoring login, not one per sample.
- [ ] **Step 7: README:** Dashboard section (figures, ten minutes of history, nothing installed, what an unreachable card looks like), layout table rows for `lib/remote.js` and `lib/monitor.js`.
- [ ] **Step 8: Commit** `Dashboard: live figures and graphs for each machine`.

---

## Stage 3: VPN

### Task 6: VPN runner and routes

**Files:** Create `lib/vpn.js`. Modify `server.js`. Test: `test/units.test.js`, `test/server.test.js`.

**Interfaces:**
- Consumes: `Remote.exec` with `onEnd` (Task 4); `host.vpn.script` (Task 1).
- Produces, in `lib/vpn.js`:
  - `parseList(text) → { servers: string[], active: string|null }` — the name is the first column after an optional leading `* `; names not matching `^[a-z0-9-]{1,32}$` are dropped.
  - `parseRotate(code, text) → { ok: true, from, to, name, note } | { ok: true, unchanged: true, name } | { ok: false, error }` per the spec's outcome table: the **last** `egress IP: OLD -> NEW  (name)` line gives `from`, `to`, `name`; `note` is `"The exit IP did not change."` when an `IP did not change` line is present, else `""`; on exit 1 `error` is the text of the last `[!]` line without the `[!] ` prefix, or of the last non-empty line (covers `no such config: x`), or `"The switch failed."`.
  - `rotateCommand(script, name?) → string` — exactly: `mkdir -p ~/.cache/lab-console && <script> rotate[ <name>] > ~/.cache/lab-console/vpn-rotate.log 2>&1; code=$?; cat ~/.cache/lab-console/vpn-rotate.log; exit $code`. Throws if `name` is given and does not match the pattern.
  - `class Vpn { constructor(config, remote, { now = Date.now } = {}) }`
    - `async info(hostId) → { servers, active, ip }` — runs `<script> list` and `<script> ip` (10 s each); `ip` is the trimmed output if it looks like an IP address, else `null`.
    - `async rotate(hostId, name?) → parseRotate result`, plus on a timeout or lost connection `{ ok: false, error: 'The switch did not finish in time. Its outcome is unknown.', status: string|null }` where `status` is the `egress IP: …` line of a following `<script> status` run, or `null`.
    - Throws `Error` with `.code = 'no-vpn'` for a machine without `vpn`, `.code = 'busy'` while a rotate holds the lock, `.code = 'bad-name'` when `name` fails the pattern or is not in a `list` run made inside this call (nothing else is executed in that case).
    - The lock is released when the remote command really ends (`onEnd`); if it had not ended when `rotate` returned, 60 s after that at the latest.
- Produces, in `server.js`: `createApp(config, { vpn, … })`; `GET /api/vpn?host=<id>` → `info` or 404 `{ error }` (unknown machine or no VPN) / 502; `POST /api/vpn/rotate` body `{ host, name? }` → the result with 200, 409 `{ error: 'A switch is already under way.' }`, 400 for a bad name, 404, 502. Cookie on both; same-page check on the POST.

- [ ] **Step 1: Write the failing unit tests.**

```js
test('vpn: list is parsed and odd names are dropped', () => {
  const text = '  ca-mon  ca-mon.vpn.example.net:51820\n* ca-van  ca-van.vpn.example.net:51820  (active)\n  Bad_Name  x:1\n';
  assert.deepEqual(parseList(text), { servers: ['ca-mon', 'ca-van'], active: 'ca-van' });
  assert.deepEqual(parseList(''), { servers: [], active: null });
});
test('vpn: every rotate outcome is understood', () => {
  assert.deepEqual(parseRotate(0, '[*] wg0: switching to us-lax (203.0.113.236)\n[*] egress IP: 198.51.100.169 -> 203.0.113.237  (us-lax)\n'),
    { ok: true, from: '198.51.100.169', to: '203.0.113.237', name: 'us-lax', note: '' });
  assert.equal(parseRotate(0, '[*] egress IP: 1.1.1.1 -> 1.1.1.1  (us-chi)\n[!] IP did not change\n').note, 'The exit IP did not change.');
  assert.deepEqual(parseRotate(0, 'us-chi is already the active server\n'), { ok: true, unchanged: true, name: 'us-chi' });
  assert.deepEqual(parseRotate(1, 'no such config: zz\n'), { ok: false, error: 'no such config: zz' });
  assert.match(parseRotate(1, '[!] could not resolve x.example; tunnel left unchanged\n').error, /tunnel left unchanged/);
  assert.match(parseRotate(1, '[*] wg0: switching\n[!] no connectivity through us-dal; going back to the previous server\n').error, /going back/);
  assert.match(parseRotate(1, '[!] us-phx.conf uses a different key pair\n').error, /different key pair/);
  assert.deepEqual(parseRotate(1, ''), { ok: false, error: 'The switch failed.' });
});
test('vpn: only the four commands can be formed', async () => {
  // fake remote recording every command string while info() and rotate() run, including refused calls
  // every recorded command is `${script} list`, `${script} ip`, `${script} status`, or rotateCommand(script[, name])
  // none contains ' up' or ' down'
  assert.throws(() => rotateCommand('/s/vpn.sh', 'us-chi; reboot'));
});
test('vpn: a name must be in the list just read', async () => {
  // rotate('pi', 'us-zzz') with list lacking it -> rejects code 'bad-name'; recorded commands are only [list]
  // rotate('pi', 'US-CHI'), rotate('pi', '../x'), rotate('pi', '') -> 'bad-name' ; no rotate command recorded
});
test('vpn: one switch at a time, and the lock outlives a timeout', async () => {
  // first rotate pending -> second rejects code 'busy'
  // exec resolves { ended: false } -> result.ok false, error mentions outcome unknown, status carries the egress line
  // still 'busy' until onEnd fires or injected now() passes +60 s
});
test('vpn: a machine without vpn configured has no controls', async () => { /* info and rotate reject code 'no-vpn' */ });
```

- [ ] **Step 2: Run `npm test`.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement `lib/vpn.js`.**
- [ ] **Step 4: Write the failing server tests:** `GET /api/vpn` without cookie 403, unknown machine 404, a machine without `vpn` 404; `POST /api/vpn/rotate` without the page's Origin 403, fake `busy` → 409, fake `bad-name` → 400, success → 200 with the fake's body.
- [ ] **Step 5: Implement the routes and wiring** (the `Vpn` shares the `Remote` built in Task 5).
- [ ] **Step 6: Run `npm test`.** Expected: PASS.
- [ ] **Step 7: Commit** `VPN: list, exit IP and switch for a machine, through fixed commands only`.

### Task 7: VPN row on the card

**Files:** Modify `public/dashboard.js`, `public/app.css`, `README.md`, the owner's `config.json` (see Step 2).

**Interfaces:** Consumes `GET /api/vpn`, `POST /api/vpn/rotate` (Task 6); `hosts[].vpn` in `/api/metrics` (Task 5); `#ask-dialog` (Task 3).

- [ ] **Step 1: Draw the VPN row** on a card whose machine has `vpn: true`: active server and exit IP, a `<select>` of the other servers with **Switch**, and **Random**. Either opens `#ask-dialog` with `Switch <label>'s VPN to <name>? Running scans and sessions on <label> may see dropped connections.` (Random: `…to a random other server?`), Cancel focused. While the request runs the row shows "switching…" with both buttons disabled. Afterwards: `Now on us-lax · 203.0.113.237` plus any `note`; `Already on us-chi`; or `Not switched: <error>` (and the `status` line when present). Fetch `/api/vpn` when the Dashboard is shown, after every switch, and every 60 s while it is visible. A 409 shows "A switch is already under way."
- [ ] **Step 2: Ask the owner before touching their machines.** Adding `"vpn": { "script": "/home/lab/vpn/vpn.sh" }` to the `lab-vm` host in `config.json`, and running a real switch, both need the owner's go-ahead: a switch interrupts whatever is running on the VM. With it: `npm start`; expected the row shows the active server and exit IP; **Random** then confirm; expected "switching…" for 3–15 s then the new server and a different exit IP; an open lab-vm terminal stays connected; `cat ~/.cache/lab-console/vpn-rotate.log` in that terminal shows the script's output. Without it: verify the row with the list and IP only and say the switch was not exercised.
- [ ] **Step 3: README:** a "VPN" section (what the buttons do, that the page cannot turn the VPN off or on, the confirmation, the log file on the machine, the `hosts[].vpn.script` config row), the Security section's new line ("fixed commands only"), layout table row for `lib/vpn.js`.
- [ ] **Step 4: Run `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** `Dashboard: switch lab-vm's VPN server from its card`.
