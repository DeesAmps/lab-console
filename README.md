# Lab console

A small local web page that keeps the terminals for your own machines in one place.
Each machine opens as a browser tab with a real SSH terminal, already signed in with the
key you use today. A status strip shows which machines are up and lets you pause or
resume a Hugging Face Inference Endpoint, so a forgotten GPU does not keep billing.

```
┌ Lab console ─────────────────────────────────────────────┐
│ [server ●] [lab VM ●] [+]         my-model: running      │
│                                   $2.50/h  [Pause]       │
├──────────────────────────────────────────────────────────┤
│ you@server:~$ _                                          │
└──────────────────────────────────────────────────────────┘
```

## What it does

- **Terminals in tabs.** One tab per machine, with `+` for more sessions. Resizing,
  colours, full-screen programs such as `tmux` and `htop` all work.
- **No typing of credentials.** The server process reads your existing SSH key files
  and connects for you. Keys and tokens never reach the browser.
- **Machine status.** A dot per machine shows whether its SSH port answers.
- **Endpoint control.** Shows the state of one Hugging Face Inference Endpoint and
  offers Pause or Resume.
- **Reconnect.** When a session ends, press Enter in its tab to connect again.
- **Copy and paste that cannot run a command by accident.** See below.
- **Files.** Browse a machine's folders and copy a file to this computer. See below.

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
| `endpoint` | Optional. `namespace`, `name`, `tokenFile` (a file holding a Hugging Face token) and `pricePerHour` for display. |

`config.json` holds paths, not secrets, and is ignored by git all the same because it
describes your network.

## Security

The page is a shell on every configured machine, so access is deliberately narrow:

- **This computer only.** It listens on `127.0.0.1` and refuses requests whose `Host`
  header is anything else, which blocks DNS-rebinding from outside sites.
- **A secret per run.** The printed link carries a random 256-bit secret. It is
  exchanged for an `HttpOnly`, `SameSite=Strict` cookie and dropped from the address bar.
  Without it nothing is served, not even the page's scripts.
- **Same-page checks.** Terminal connections and the pause and resume actions must come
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
file naming and the endpoint client. They start the server on a free local port and contact nothing outside it.

## Layout

| Path | Purpose |
|---|---|
| `server.js` | HTTP server, WebSocket bridge to SSH |
| `lib/auth.js` | The secret, cookie and origin checks |
| `lib/config.js` | Loading and validating `config.json` |
| `lib/hostkeys.js` | Host-key pinning |
| `lib/ssh.js` | How every SSH connection is made: key file and pinned host key |
| `lib/files.js` | Listing remote folders and copying a file here, over SFTP |
| `lib/endpoint.js` | Hugging Face endpoint status, pause, resume |
| `public/` | The page: tabs, terminals, status strip |
| `public/paste.cjs` | What a paste may contain; shared by the page and the tests |

Built with [xterm.js](https://xtermjs.org/), [ssh2](https://github.com/mscdex/ssh2) and
[ws](https://github.com/websockets/ws).
