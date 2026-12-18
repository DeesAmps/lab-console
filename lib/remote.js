// Commands run on the configured machines over one kept SSH connection each, for the monitor and the VPN controls.
// A command that takes too long is given up on here, but never signalled or killed on the machine.
import { Client } from 'ssh2';
import { sshOptions } from './ssh.js';

const MAX_OUTPUT = 1024 * 1024;
const FIRST_WAIT_MS = 5000;
const LONGEST_WAIT_MS = 60000;

/**
 * Opens a connection with the machine's key and pinned host key; resolves with the client once it is ready.
 * `notice` is called with the first-connection note; a refused host key is the reason the connection failed.
 * makeClient is there for the tests.
 */
export function defaultConnect(host, hostKeys, notice = () => {}, makeClient = () => new Client()) {
  return new Promise((resolve, reject) => {
    const ssh = makeClient();
    let checked = null; // what the host-key check answered: "known", "new" or "changed"
    let refusedKey = null;
    let ready = false;
    const fail = (text) => {
      if (ready) return;
      ssh.end();
      reject(new Error(refusedKey || text));
    };
    ssh.on('ready', () => {
      ready = true;
      resolve(ssh);
    });
    ssh.on('error', (err) => fail(`Connection to ${host.label} failed: ${err.message}`));
    ssh.on('close', () => fail(`The connection to ${host.label} closed.`));
    const keys = hostKeys && { check: (...args) => (checked = hostKeys.check(...args)) };
    const said = (text) => {
      if (checked === 'new') notice(text);
      else refusedKey = text;
    };
    try {
      ssh.connect(sshOptions(host, keys, said));
    } catch (e) {
      reject(e);
    }
  });
}

export class Remote {
  /** onNotice is called once per machine and note, e.g. to print the first-connection note where the console runs. */
  constructor(config, hostKeys, connect = defaultConnect, { onNotice = () => {} } = {}) {
    this.config = config;
    this.hostKeys = hostKeys;
    this.connect = connect;
    this.onNotice = onNotice;
    this.problems = new Map(); // host id -> why the last connection to it failed, until one succeeds
    this.notices = new Map(); // host id -> the first-connection note, kept until the console stops
    this.links = new Map(); // host id -> { ready: Promise<link>, client, dropped, open: Set of "connection lost" callbacks }
    this.waits = new Map(); // host id -> { ms, until }: after a failed connection, no new try before `until`
    this.closed = false;
  }

  #host(hostId) {
    const host = this.config.hosts.find((h) => h.id === hostId);
    if (!host) throw new Error('No such machine.');
    return host;
  }

  /** The machine's open connection, or a new one; refuses at once while waiting after a failure. */
  #link(host) {
    const existing = this.links.get(host.id);
    if (existing) return existing.ready;
    const wait = this.waits.get(host.id);
    if (wait && Date.now() < wait.until) {
      const seconds = Math.ceil((wait.until - Date.now()) / 1000);
      return Promise.reject(new Error(`${host.label} could not be reached; the next try is in ${seconds} s.`));
    }
    const link = { client: null, dropped: false, open: new Set() };
    const notice = (text) => {
      if (this.notices.get(host.id) === text) return;
      this.notices.set(host.id, text);
      this.onNotice(text);
    };
    link.ready = (async () => this.connect(host, this.hostKeys, notice))().then(
      (client) => {
        this.waits.delete(host.id);
        this.problems.delete(host.id);
        if (this.links.get(host.id) !== link) {
          client.end();
          throw new Error('The console is closing.');
        }
        link.client = client;
        const drop = () => this.#drop(host.id, link);
        client.on('end', drop);
        client.on('close', drop);
        client.on('error', drop);
        return link;
      },
      (err) => {
        const ms = wait ? Math.min(wait.ms * 2, LONGEST_WAIT_MS) : FIRST_WAIT_MS;
        this.waits.set(host.id, { ms, until: Date.now() + ms });
        this.problems.set(host.id, err.message);
        if (this.links.get(host.id) === link) this.links.delete(host.id);
        throw err;
      },
    );
    this.links.set(host.id, link);
    return link.ready;
  }

  /** Forgets a connection that ended; commands still waiting on it resolve as not finished. */
  #drop(hostId, link) {
    if (link.dropped) return;
    link.dropped = true;
    if (this.links.get(hostId) === link) this.links.delete(hostId);
    for (const lost of [...link.open]) lost();
    link.client?.end();
  }

  /**
   * Runs command on the machine. Resolves with { code, stdout, ended }; ended is false when timeoutMs passed or the
   * connection was lost first, and stdout is then what arrived so far. onEnd is called once when the command's channel
   * really closes, even if that is after the promise resolved. Rejects when no connection could be made.
   */
  async exec(hostId, command, { timeoutMs = 10000, onEnd = () => {} } = {}) {
    if (this.closed) throw new Error('The console is closing.');
    const host = this.#host(hostId);
    const link = await this.#link(host);
    if (link.dropped) throw new Error(`The connection to ${host.label} closed.`);
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let code = null;
      let exited = false;
      let settled = false;
      let closed = false;
      const settle = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        link.open.delete(lost);
        return true;
      };
      const finish = (ended) => {
        if (settle()) resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), ended });
      };
      const refuse = (message) => {
        if (settle()) reject(new Error(`${host.label} did not run the command: ${message}`));
      };
      const lost = () => finish(false);
      // The timeout covers the wait for the channel to open too: on a half-dead connection that can take a minute.
      const timer = setTimeout(lost, timeoutMs);
      timer.unref();
      link.open.add(lost);
      const started = (err, stream) => {
        if (err) {
          // Nothing runs on the machine. If the caller was already answered, this is the end it waits for.
          if (settled) onEnd();
          return refuse(err.message);
        }
        stream.on('data', (chunk) => {
          if (settled || size >= MAX_OUTPUT) return;
          const part = chunk.subarray(0, MAX_OUTPUT - size);
          chunks.push(part);
          size += part.length;
        });
        stream.stderr?.resume();
        stream.on('exit', (exitCode) => {
          exited = true;
          code = typeof exitCode === 'number' ? exitCode : null;
        });
        stream.on('close', () => {
          if (closed) return;
          closed = true;
          finish(exited || !link.dropped);
          onEnd();
        });
      };
      try {
        link.client.exec(command, started);
      } catch (e) {
        refuse(e.message);
      }
    });
  }

  /** Why the last connection to the machine failed, in plain words, or null when it did not. */
  problem(hostId) {
    return this.problems.get(hostId) ?? null;
  }

  /** The machine's first-connection note ("its host key is now remembered"), or null. */
  notice(hostId) {
    return this.notices.get(hostId) ?? null;
  }

  /** True while the machine's connection is open. */
  connected(hostId) {
    const link = this.links.get(hostId);
    return Boolean(link?.client && !link.dropped);
  }

  close() {
    this.closed = true;
    for (const [hostId, link] of [...this.links]) {
      this.links.delete(hostId);
      if (link.client) this.#drop(hostId, link);
    }
  }
}
