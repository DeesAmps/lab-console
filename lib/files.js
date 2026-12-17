// Files on the configured machines, over SFTP: list a folder, and copy one file into the downloads folder on this computer.
// A remote file name is never trusted to choose where the copy is written; see localName and inside.
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'ssh2';
import { sshOptions } from './ssh.js';

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Turns a remote file name into a name that is safe to create in a folder on this computer, Windows included. */
export function localName(remoteName) {
  let name = String(remoteName ?? '').split(/[/\\]/).pop();
  name = name.replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '_').replace(/[. ]+$/, '').slice(0, 200);
  if (!name) return 'file';
  if (RESERVED.test(name.split('.')[0])) name = `_${name}`;
  return name;
}

/** The first of "name", "name (1)", "name (2)"… that is not taken in dir, neither finished nor as a ".part" in progress. */
export function freeName(dir, name, exists = fs.existsSync) {
  const { name: stem, ext } = path.parse(name);
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? name : `${stem} (${n})${ext}`;
    const file = path.join(dir, candidate);
    if (!exists(file) && !exists(`${file}.part`)) return candidate;
  }
}

/** True when file is strictly inside dir. */
export function inside(dir, file) {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const IDLE_MS = 60000;
const promisify = (fn) => new Promise((resolve, reject) => fn((err, value) => (err ? reject(err) : resolve(value))));

/** Says what went wrong in words that make sense in the page. */
function explain(err, what) {
  const text = { 2: 'does not exist', 3: 'cannot be read: permission denied' }[err?.code];
  return new Error(text ? `${what} ${text}.` : err?.message || 'The transfer failed.');
}

export class Files {
  constructor(config, hostKeys) {
    this.config = config;
    this.hostKeys = hostKeys;
    this.links = new Map(); // host id -> { ssh, sftp: Promise, busy, timer }
    this.writing = new Set(); // local paths being written right now
  }

  /** The folder on this computer that a machine's files are copied into. */
  folder(hostId) {
    return path.join(this.config.downloads, hostId);
  }

  #host(hostId) {
    const host = this.config.hosts.find((h) => h.id === hostId);
    if (!host) throw new Error('No such machine.');
    return host;
  }

  /** Runs work(sftp) on the machine's connection, opening one if needed. The connection closes after a minute unused. */
  async #use(hostId, work) {
    const host = this.#host(hostId);
    let link = this.links.get(hostId);
    if (!link) {
      link = { ssh: new Client(), busy: 0, timer: null };
      const { ssh } = link;
      let said = null;
      const drop = () => {
        clearTimeout(link.timer);
        if (this.links.get(hostId) === link) this.links.delete(hostId);
        ssh.end();
      };
      link.drop = drop;
      link.sftp = new Promise((resolve, reject) => {
        ssh.on('ready', () => ssh.sftp((err, sftp) => (err ? reject(err) : resolve(sftp))));
        ssh.on('error', (err) => reject(new Error(said || `Connection to ${host.label} failed: ${err.message}`)));
        ssh.on('close', () => reject(new Error(`The connection to ${host.label} closed.`)));
        ssh.connect(sshOptions(host, this.hostKeys, (text) => (said = text)));
      });
      ssh.on('error', drop);
      ssh.on('close', drop);
      link.sftp.catch(drop);
      this.links.set(hostId, link);
    }
    clearTimeout(link.timer);
    link.busy++;
    try {
      return await work(await link.sftp);
    } finally {
      link.busy--;
      if (link.busy === 0 && this.links.get(hostId) === link) {
        link.timer = setTimeout(link.drop, IDLE_MS);
        link.timer.unref();
      }
    }
  }

  /** Lists a remote folder. An empty path means the home folder. */
  list(hostId, remotePath) {
    return this.#use(hostId, async (sftp) => {
      const asked = remotePath || '.';
      let resolved;
      let items;
      try {
        resolved = await promisify((cb) => sftp.realpath(asked, cb));
        items = await promisify((cb) => sftp.readdir(resolved, cb));
      } catch (e) {
        throw explain(e, `The folder ${asked}`);
      }
      const entries = await Promise.all(items.map(async ({ filename, attrs }) => {
        let a = attrs;
        if (a.isSymbolicLink()) {
          // Show a link as what it points to; a broken one is listed but cannot be opened.
          a = await promisify((cb) => sftp.stat(path.posix.join(resolved, filename), cb)).catch(() => null);
        }
        const type = a?.isDirectory() ? 'dir' : a?.isFile() ? 'file' : 'other';
        return { name: filename, type, size: type === 'file' ? a.size : null, mtime: a ? a.mtime * 1000 : null };
      }));
      const rank = { dir: 0, file: 1, other: 1 };
      entries.sort((x, y) => rank[x.type] - rank[y.type] || x.name.localeCompare(y.name, 'en', { numeric: true, sensitivity: 'base' }));
      return { path: resolved, entries };
    });
  }

  /**
   * Copies one remote file into this machine's downloads folder. Nothing already there is replaced.
   * onProgress(received, size) is called as bytes arrive.
   */
  async download(hostId, remotePath, onProgress = () => {}) {
    if (typeof remotePath !== 'string' || !remotePath) throw new Error('No file was named.');
    return this.#use(hostId, async (sftp) => {
      let stats;
      try {
        stats = await promisify((cb) => sftp.stat(remotePath, cb));
      } catch (e) {
        throw explain(e, `The file ${remotePath}`);
      }
      if (!stats.isFile()) throw new Error('Only single files can be downloaded, not folders.');

      const folder = this.folder(hostId);
      fs.mkdirSync(folder, { recursive: true });
      const name = freeName(folder, localName(path.posix.basename(remotePath)), (f) => fs.existsSync(f) || this.writing.has(f));
      const file = path.join(folder, name);
      if (!inside(folder, file)) throw new Error('That file name cannot be saved on this computer.');
      const part = `${file}.part`;
      this.writing.add(part);
      try {
        await promisify((cb) => sftp.fastGet(remotePath, part, { step: (received, _chunk, size) => onProgress(received, size) }, cb));
        fs.renameSync(part, file);
      } catch (e) {
        fs.rmSync(part, { force: true });
        throw explain(e, `The file ${remotePath}`);
      } finally {
        this.writing.delete(part);
      }
      return { name, file, folder, size: stats.size };
    });
  }

  close() {
    for (const link of [...this.links.values()]) link.drop();
  }
}
