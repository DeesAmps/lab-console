# Lab console

A small local web page that keeps the terminals for your own machines in one place.
Each machine opens as a browser tab with a real SSH terminal, already signed in with the
key you use today. A Dashboard shows how busy each machine is, and your Hugging Face
Inference Endpoints with Start or Pause for each one; the header shows what they cost
right now, so a forgotten GPU does not keep billing.

```
┌ Lab console ───────────────────────────────────────────────────┐
│ [Dashboard] [server ● ×] [+]   [Files]               ● $2.50/h │
├────────────────────────────────────────────────────────────────┤
│ ┌ server ● ─────────────────────────────┐                      │
│ │ CPU   34%                    ▂▃▅▃▂▄▆▃ │                      │
│ │ MEM   11.2 GB / 32.0 GB      ▅▅▅▆▆▆▆▆ │                      │
│ │ DISK  61% of 500.0 GB                 │                      │
│ │ NET   ↓ 2.0 MB/s  ↑ 0.3 MB/s ▁▁▃▁▁▂▁▁ │                      │
│ │ GPU   78%  19.0 GB / 24.0 GB  71°C ▆▇ │                      │
│ │ up 12 d · load 1.20                   │                      │
│ │ [Terminal] [Files]                    │                      │
│ └───────────────────────────────────────┘                      │
│ ┌ Endpoints ──────────────────────── spending now: $2.50/h ⟳ ┐ │
│ │ small-model   ready      $2.50/h            [Pause]        │ │
│ │ big-model     paused     $11.00/h  [Start · $11.00/h]      │ │
│ └────────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────┘
```

## What it does

- **Dashboard.** The page opens on it. See below.
- **Terminals in tabs.** Open a machine from `+`; each session is a tab. Resizing,
  colours, full-screen programs such as `tmux` and `htop` all work.
- **No typing of credentials.** The server process reads your existing SSH key files
  and connects for you. Keys and tokens never reach the browser.
- **Machine figures.** A card per machine with CPU, memory, disk, network and GPU use,
  and graphs of the last ten minutes. See below.
- **Endpoint control.** Every Hugging Face Inference Endpoint in your accounts, with
  Start or Pause for each and the total spent per hour. See below.
- **Reconnect.** When a session ends, press Enter in its tab to connect again.
- **Copy and paste that cannot run a command by accident.** See below.
- **Files.** Browse a machine's folders and copy a file to this computer. See below.

## Dashboard

**Dashboard** is the first tab and cannot be closed. The page opens on it, and no
terminal is opened until you ask for one with `+`. **Files** is for terminal tabs, so it
is greyed out while the Dashboard shows.

The header's total, `$2.50/h` or `endpoints idle`, is visible from every tab; click it to
come back to the Dashboard.

Above the Endpoints card there is a card for each machine in `config.json`:

- **CPU**, **MEM**, **NET** and one **GPU** row per graphics card, each with its current
  figure and a small graph of the last ten minutes (120 samples, one every 5 s). The NET
  graph draws download in blue and upload in grey. A GPU row appears only on a machine
  where `nvidia-smi` answers; hover it for the card's name.
- **DISK** (the root filesystem), how long the machine has been up, and its load.
- **Terminal** selects the machine's terminal tab, or opens one. **Files** does the same
  and opens the Files panel beside it.

A figure at 90 % or more (CPU, memory, disk, GPU memory), or a GPU at 85 °C or more, is
drawn in amber. A figure the machine did not report shows as `–`.

The figures come from one SSH connection per machine, made with the same key and pinned
host key as the terminals and kept open. Every 5 s it runs one fixed command that reads
`/proc`, `df` and `nvidia-smi`. Nothing is installed on the machines, and it is one login
for as long as the connection holds, not one per sample. The page asks for new figures only while the Dashboard
is the shown tab and the browser tab is not hidden; the server keeps sampling meanwhile,
so the graphs are full when you come back.

A machine that does not answer gets a grey card saying `not reachable · last seen 14:05`
(or just `not reachable` if it never answered since the console started), and its old
figures are not shown. Its Terminal and Files buttons stay, so you can try it. A machine
whose answer has no readable figures says `figures are not available for this machine`.
Its `+` menu dot is green while this connection is open, and otherwise shows whether its
SSH port answers.

## Endpoints

The Endpoints card lists every endpoint in `config.json`, in that order, then any other
endpoint the same accounts hold, by name. Those found this way are marked **new** and can
be started and paused like the others; their price is not known until you add them to
`config.json`. Set `discoverEndpoints` to `false` to list only the configured ones.

| Badge | Meaning | Button |
|---|---|---|
| **ready** (green) | Running and billing | Pause |
| **initializing** · 6 min (amber) | Starting up, or changing; billing already | Pause |
| **paused** (grey) | Stopped, not billing | Start · $X/h |
| **asleep** (grey) | Scaled to zero; wakes on the next request | Pause |
| **failed** (red) | Hugging Face's message is shown | none |
| **offline** (red) | The status could not be read, or the endpoint is not in the account | none |

- **Start always asks first,** with the price per hour, or a warning when the price is
  not known. Cancel has the focus, so a stray Enter starts nothing. Pause does not ask.
- **Spending now** adds the prices of the endpoints that are billing. An unpriced one
  that is billing adds `+ unpriced`. When a state could not be read (an offline or stale
  row, or the console not answering) it says `endpoints: status unknown`, or `+ unknown`
  after the sum, in red.
- States are read every 15 seconds, every 5 while one is initializing; `⟳` asks
  Hugging Face again at once. A **stale** mark means the last list call failed and the
  row shows the last known state.

## VPN

A machine whose `config.json` entry has `vpn.script` gets a VPN row on its card: the
server it is on now, its exit IP, a list of the other servers with **Switch**, and
**Random**. Either one asks first, because a switch interrupts connections: running
scans and sessions on that machine may see them drop. Cancel has the focus, so Enter
does not go ahead. While it runs the row says `switching…` and its buttons are greyed;
a few seconds later it says `Now on us-lax · 203.0.113.237` (or `Already on us-chi`, or
`Not switched:` and the reason the script or the console gave for refusing it). When the
switch may have happened but no result was seen (no answer within 60 s, the console
closed meanwhile, or the switch ended without a result the console recognises), the row
says `Outcome unknown:` and the reason; check the server shown once the row refreshes.
While one runs another is refused with `A switch is already under way.`, and after a
switch whose end was not seen a new one is refused for a minute, as long as the console
keeps running. Open terminals are expected to stay
connected, because SSH from this computer uses the lab network, which the VPN does not
carry; this has not been confirmed yet.

The page can only switch from one server to another. It cannot turn the VPN off or on,
and no command it runs stops the tunnel. The script writes what it did to
`~/.cache/lab-console/vpn-rotate.log` on the machine. The row is asked for when the
Dashboard is shown, after each switch, and every 60 s while it is visible. Nothing
appears on a machine until the owner adds `vpn.script` for it in `config.json`.

## Copy and paste

| To do this | Use |
|---|---|
| Copy | Select text, then `Ctrl+C` or `Ctrl+Shift+C`, or right-click |
| Paste | `Ctrl+V` or `Ctrl+Shift+V`, or right-click with nothing selected |
| Interrupt a program | `Ctrl+C` with nothing selected, as usual |

Pasting into a shell is where accidents happen, so every paste is checked first:

- **A copied line never runs itself.** Trailing newlines are removed, so the text lands
  on the command line and waits for you to press Enter.
- **Several lines ask first.** A box shows what is about to be pasted and where. Cancel
  has the focus, so a stray Enter does not confirm it.
- **Hidden control characters are removed.** Text copied from a web page can carry
  escape sequences that make a terminal treat the rest of a paste as typed commands.
  They are stripped before anything is sent.

## Files

**Files** in the header opens a panel for the machine in the active tab. It starts in
your home folder there: click a folder to open it, `↑` to go up, or type a path and
press Enter. Click a file to copy it to this computer.

- Copies land in `~/Downloads/lab-console/<machine id>/`. Set `downloads` in
  `config.json` to use another folder. **Open folder** shows it in the file manager.
- **Nothing is overwritten.** A name already taken becomes `report (1).pdf`, and so on.
- **The original stays where it is.** Files are copied, never moved or deleted.
- A copy in progress is written as `name.part` and renamed when complete, so a file
  with its real name is always whole.

One file at a time; folders and sending files to a machine are not supported yet.

## Setup

Requires Node.js 22 or newer.

```
npm install --ignore-scripts
cp config.example.json config.json    # then edit it
npm start
```

`npm start` prints a link and opens it in your browser. On Windows, `start.cmd` does
the same from a double-click.

### config.json

| Field | Meaning |
|---|---|
| `port` | Local port for the page. Default 7681. |
| `downloads` | Folder on this computer for copied files. Default `~/Downloads/lab-console`. |
| `hosts[].id` | Short name used internally: lowercase letters, digits, dashes. |
| `hosts[].label` | Name shown on the tab. |
| `hosts[].host`, `port`, `username` | Where to connect. Port defaults to 22. |
| `hosts[].keyFile` | Path to the private key for that machine. `~` is your home folder. |
| `hosts[].vpn.script` | Optional. Full path, on that machine, of the VPN script (it must answer `list`, `ip`, `status` and `rotate`). Without it the machine has no VPN row; a switch needs the owner to add it for a machine. |
| `endpoints[]` | Optional. `namespace`, `name`, `tokenFile` (a file holding a Hugging Face token), `pricePerHour` for display, and `label` (defaults to the name). Each name is used once, whatever its namespace. The old single `endpoint` object is still accepted. |
| `discoverEndpoints` | Optional, default `true`: also list the other endpoints in the configured namespaces. |

`config.json` holds paths, not secrets, and is ignored by git all the same because it
describes your network.

## Security

The page is a shell on every configured machine, so access is deliberately narrow:

- **This computer only.** It listens on `127.0.0.1` and refuses requests whose `Host`
  header is anything else, which blocks DNS-rebinding from outside sites.
- **A secret per run.** The printed link carries a random 256-bit secret. It is
  exchanged for an `HttpOnly`, `SameSite=Strict` cookie and dropped from the address bar.
  Without it nothing is served, not even the page's scripts.
- **Same-page checks.** Terminal connections, the start and pause actions and the VPN
  switch must come from the page itself; requests from other sites open in the same
  browser are refused.
- **Host keys are pinned.** A machine's SSH host key is remembered on first connection
  (`known-hosts.json`). If it later changes, the connection is refused with an explanation.
- **Copied files stay in one folder.** A file's name on the machine never decides where
  it is written here: it is reduced to a plain, Windows-safe name inside the downloads folder.
- **Fixed commands only for the VPN.** A switch runs the configured script with a server
  name that matched `^[a-z0-9-]{1,32}$` and the script's own fresh list. Nothing typed on
  the page reaches a shell, and no command turns the VPN off or on.
- **Key-based login only.** There is no password prompt and nothing to store.

Passphrase-protected keys are not supported yet. Anyone who can run programs as you on
this computer can already read your keys; this tool does not change that.

## Tests

```
npm test
```

The tests cover the access checks, config validation, host-key pinning, paste cleaning,
file naming, the endpoint client and how each endpoint state is shown, how a machine's
figures are read and written, the VPN command and its answers, and the commands kept connections run. They start the server on a free local port and contact nothing outside it.

## Layout

| Path | Purpose |
|---|---|
| `server.js` | HTTP server, WebSocket bridge to SSH |
| `lib/auth.js` | The secret, cookie and origin checks |
| `lib/config.js` | Loading and validating `config.json` |
| `lib/hostkeys.js` | Host-key pinning |
| `lib/ssh.js` | How every SSH connection is made: key file and pinned host key |
| `lib/files.js` | Listing remote folders and copying a file here, over SFTP |
| `lib/endpoint.js` | Hugging Face endpoints: discovery, status, pause, resume |
| `lib/remote.js` | One kept SSH connection per machine, for running fixed commands on it |
| `lib/vpn.js` | The VPN list, exit IP and switch for a machine, through fixed commands only |
| `lib/monitor.js` | The sample command run every 5 s, reading its answer into figures, and the last ten minutes of them |
| `public/` | The page: tabs, terminals, Dashboard |
| `public/app.js` | Tabs, terminals, copy and paste, Files panel |
| `public/dashboard.js` | The Dashboard: the machine cards, the Endpoints card and the header total |
| `public/dash.cjs` | What each endpoint state is shown as, the spending total, the VPN question and result lines, and how machine figures and graphs are written; shared by the page and the tests |
| `public/paste.cjs` | What a paste may contain; shared by the page and the tests |

Built with [xterm.js](https://xtermjs.org/), [ssh2](https://github.com/mscdex/ssh2) and
[ws](https://github.com/websockets/ws).
