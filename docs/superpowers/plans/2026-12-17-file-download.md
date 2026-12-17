# Files Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Browse a lab machine's folders from the page and copy one file to a folder on this PC.

**Architecture:** The server opens an SFTP channel with `ssh2` using the same connect options as terminals, lists folders, and writes downloads itself under a configured folder. The page gets a side panel that calls three new HTTP routes.

**Tech Stack:** Node 22, `ssh2` (SFTP), plain browser JS. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-17-file-download-design.md`

## Global Constraints

- No new dependencies.
- Default downloads folder `~/Downloads/lab-console`; files land in `<downloads>/<host id>/<name>`.
- Never overwrite: ` (1)`, ` (2)`, … before the extension.
- Write as `<name>.part`, rename when complete, remove on failure.
- All new routes need the session cookie; POSTs also need the same-page check.
- Tests contact nothing outside this computer.

## Review Focus

- Remote name that is hostile on Windows (`..`, `a/b`, `CON`, `x:y`, trailing dot): must land inside the folder under a safe name. Test in Task 1.
- Name collision, including with a leftover `.part`: neither is overwritten. Test in Task 1.
- Download of a folder or symlink to a folder: refused with a plain message. Checked in `Files.download`.
- Machine down or key unreadable: panel shows the reason, server does not crash. Server test in Task 3 (host is a closed port).
- Connection dropped mid-transfer: `.part` removed, error reported.

---

### Task 1: Local naming helpers and config

**Files:** Create `lib/files.js`; modify `lib/config.js`, `config.example.json`; test `test/units.test.js`.

**Produces:**
- `localName(remoteName: string): string` — base name safe on Windows; never empty (`file` as fallback).
- `freeName(dir: string, name: string, exists = fs.existsSync): string` — first of `name`, `stem (1).ext`, … for which neither it nor its `.part` exists.
- `inside(dir: string, file: string): boolean`
- `checkConfig` returns `downloads` (expanded, default `~/Downloads/lab-console`); a non-string value throws.

- [ ] Tests: `localName('a/b\\c:d?.txt') === 'c_d_.txt'`-style cases, `CON.txt` → `_CON.txt`, `'..'` → `file`, `'x. '` → `x`; `freeName` skips taken names and `.part`s; `inside` rejects `..`; config default and override.
- [ ] Implement, run `npm test`.

### Task 2: SFTP access

**Files:** Create `lib/ssh.js`; modify `server.js` (terminal uses it), `lib/files.js`.

**Produces:**
- `sshOptions(host, hostKeys, note): object` — throws `Error('The key file for <label> could not be read.')`.
- `class Files { constructor(config, hostKeys); list(hostId, path): Promise<{path, entries:[{name,type:'dir'|'file'|'other',size,mtime}]}>; download(hostId, path, onProgress): Promise<{name, file, folder, size}>; folder(hostId): string; close() }` — one connection per host, closed after 60 s idle.

- [ ] Move connect options out of `openTerminal`; existing tests still pass.
- [ ] Implement `Files`.

### Task 3: Routes

**Files:** modify `server.js`; test `test/server.test.js`.

- `GET /api/files?host=&path=` → 200 listing, 404 unknown host, 502 `{error}`.
- `POST /api/files/download` `{host,path}` → `application/x-ndjson` lines `{received,size}` then `{saved,folder,name}` or `{error}`.
- `POST /api/files/reveal` `{host}` → opens `files.folder(host)`; 204.

- [ ] Tests: each route 403 without cookie; POSTs 403 with foreign Origin; unknown host 404; listing an unreachable host gives 502 with `error`.
- [ ] Implement, run `npm test`.

### Task 4: Panel

**Files:** modify `public/index.html`, `public/app.js`, `public/app.css`, `README.md`.

- [ ] Files button, side panel (path line, entries, status with Open folder), per-host remembered path, terminal refits when the panel toggles.
- [ ] README Files section, config field, layout table.
- [ ] Verify end to end against a real machine.
