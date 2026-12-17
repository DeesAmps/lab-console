# Files panel: copy a file from a lab machine to this PC

## Intent

When something on a lab machine produces a file (a report on lab-vm, for example), get it
onto this PC from the console page, without opening a separate scp or WinSCP session and
without remembering the exact path.

## Goals

- Browse a machine's folders from the page and copy a chosen file to a folder on this PC.
- Reuse the hosts, keys and host-key pinning already in `config.json`. No new dependency.
- Keep the page's security posture: nothing new is reachable without the run secret and
  the same-page check, and a remote file name can never make the server write outside the
  downloads folder.

## Non-goals (for this version)

- Sending files from this PC to a machine.
- Copying whole folders, or several files in one action.
- Deleting, renaming or editing remote files. The source file is left in place ("move"
  means copy here, so a failed transfer cannot lose a report).
- Previewing files in the page.

## Anti-goals

- Overwriting a file already on this PC.
- Leaving a half-written file that looks complete.

## Approaches

1. **Files panel per machine (chosen).** A button opens a remote folder listing; click
   through to the file and press Download. Chosen by the user for usability: no need to
   know the path.
2. **Type or paste a path.** Less to build, no browsing. Rejected: needs the exact path.
3. **A command typed in the terminal.** Smooth in use, but needs a helper installed on
   every machine. Rejected.

## Design

### What you see

```
┌ Lab console ──────────────────────────────────────────────────┐
│ [server ●] [lab-vm ●] [+]        [Files]    my-model: running │
├──────────────────────────────────────┬────────────────────────┤
│ pi@lab-vm:~$ _                       │ lab-vm  /home/pi/reports│
│                                      │ ↑ ..                    │
│                                      │ 📁 old                  │
│                                      │ report-12-17.pdf 240 KB ⤓│
│                                      │ run.log           3 KB ⤓│
│                                      ├────────────────────────┤
│                                      │ Saved report-12-17.pdf  │
│                                      │ [Open folder]           │
└──────────────────────────────────────┴────────────────────────┘
```

- A **Files** button in the header toggles a side panel for the active tab's machine.
  Switching tabs switches the panel to that machine, remembering each machine's folder.
- The panel starts in the remote home folder. Folders first, then files, by name. Each
  file shows size and modified time. Click a folder to enter it; `..` goes up. The path
  line is editable, so a known path can be pasted.
- Clicking a file's download control copies it. The panel shows progress, then where it
  was saved and an **Open folder** button that opens that folder in Explorer.
- Errors (permission denied, machine down, no such folder) appear in the panel in plain
  words.

### Where files land

- New optional config field `downloads`, default `~/Downloads/lab-console`. Files go to
  `<downloads>/<host id>/<file name>`; folders are created as needed.
- A name already taken gets ` (1)`, ` (2)`, … before the extension. Nothing is overwritten.
- The file is written as `<name>.part` and renamed when complete; a failed transfer
  removes the `.part`.

### Server

- `lib/files.js`: opens an SFTP channel with `ssh2` using the same connect options and
  host-key check as terminals (that connect code is shared, not copied). One connection
  per machine is kept and closed after about a minute idle.
- `GET /api/files?host=<id>&path=<remote path>`: returns the resolved path and entries
  (`name`, `type`, `size`, `mtime`). Empty path means the home folder.
- `POST /api/files/download` with `{ host, path }`: copies the file and streams progress
  as lines of JSON, ending with the saved local path or an error.
- `POST /api/files/reveal` with `{ host }`: opens that machine's downloads folder. It
  takes no path from the page.
- All three require the session cookie; the POSTs also require the same-page check, as
  the endpoint actions do. Only regular files can be downloaded.
- The local name is the remote base name with characters Windows forbids replaced, and
  reserved names (`CON`, `NUL`, …) and trailing dots or spaces handled; the final path
  is checked to be inside the machine's downloads folder.

### Tests

Unit tests for local name cleaning, the no-overwrite naming and the inside-the-folder
check; server tests that the new routes refuse requests without the cookie or from
another origin. As now, tests contact nothing outside this computer.

### Docs

README: a "Files" section, the `downloads` config field, and the new file in the layout
table. `config.example.json` gains `downloads`.

## Calls made by the designer (not decided by the user)

- Copy rather than move; download only, no upload.
- Single regular files only.
- Default folder `~/Downloads/lab-console/<host id>/`, with the Open folder button.
- Side panel beside the terminal rather than a dialog, so the terminal stays visible.

## Left to the builder

- The progress wire format details, the idle timeout value, panel width and styling
  within the existing look.
