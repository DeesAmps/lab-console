# Lab console

A small local web page that keeps the terminals for your own machines in one place.
Each machine opens as a browser tab with a real SSH terminal, already signed in with the
key you use today. A Dashboard shows your Hugging Face Inference Endpoints and lets you
start or pause each one, and the header shows what they cost right now, so a forgotten
GPU does not keep billing.

```
┌ Lab console ───────────────────────────────────────────────────┐
│ [Dashboard] [server ● ×] [+]   [Files]               ● $2.50/h │
├────────────────────────────────────────────────────────────────┤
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
- **Machine status.** A dot per machine shows whether its SSH port answers.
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
  that is billing adds `+ unpriced`.
- States are read every 15 seconds, every 5 while one is initializing; `⟳` asks
  Hugging Face again at once. A **stale** mark means the last list call failed and the
  row shows the last known state.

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
| `endpoints[]` | Optional. `namespace`, `name`, `tokenFile` (a file holding a Hugging Face token), `pricePerHour` for display, and `label` (defaults to the name). The old single `endpoint` object is still accepted. |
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
- **Same-page checks.** Terminal connections and the start and pause actions must come
  from the page itself; requests from other sites open in the same browser are refused.
- **Host keys are pinned.** A machine's SSH host key is remembered on first connection
  (`known-hosts.json`). If it later changes, the connection is refused with an explanation.
- **Copied files stay in one folder.** A file's name on the machine never decides where
  it is written here: it is reduced to a plain, Windows-safe name inside the downloads folder.
- **Key-based login only.** There is no password prompt and nothing to store.

Passphrase-protected keys are not supported yet. Anyone who can run programs as you on
this computer can already read your keys; this tool does not change that.

## Tests

```
npm test
```

The tests cover the access checks, config validation, host-key pinning, paste cleaning,
file naming, the endpoint client and how each endpoint state is shown. They start the server on a free local port and contact nothing outside it.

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
| `public/` | The page: tabs, terminals, Dashboard |
| `public/app.js` | Tabs, terminals, copy and paste, Files panel |
| `public/dashboard.js` | The Dashboard: the Endpoints card and the header total |
| `public/dash.cjs` | What each endpoint state is shown as, and the spending total; shared by the page and the tests |
| `public/paste.cjs` | What a paste may contain; shared by the page and the tests |

Built with [xterm.js](https://xtermjs.org/), [ssh2](https://github.com/mscdex/ssh2) and
[ws](https://github.com/websockets/ws).
