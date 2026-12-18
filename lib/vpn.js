// VPN controls for a machine that has `vpn.script` in the config: the server list, the exit IP, and a switch.
// Only four commands can be formed: `<script> list`, `<script> ip`, `<script> status`, and the rotate wrapper.
// Nothing from the page reaches them except a server name that matched NAME and a list read just before.

const NAME = /^[a-z0-9-]{1,32}$/;
const SCRIPT_PATH = /^\/[A-Za-z0-9._/-]+$/;
const SHORT_MS = 10000;
const ROTATE_MS = 60000;
const HOLD_MS = 60000; // after a switch whose end was not seen, no new one for this long
const LOG = '~/.cache/lab-console/vpn-rotate.log';
const MAX_REASON = 200; // no text from the machine sent to the page is longer than this
const cut = (text) => text.slice(0, MAX_REASON);
const UNKNOWN = 'The switch did not finish in time. Its outcome is unknown.';

/** An Error with a code the routes turn into a status. */
function refused(message, code) {
  return Object.assign(new Error(message), { code });
}

/** The script path, after checking again that it is safe to put in a command unquoted. */
function safeScript(script) {
  if (typeof script !== 'string' || !SCRIPT_PATH.test(script) || script.split('/').includes('..')) {
    throw new Error('The VPN script path in the config is not a safe absolute path.');
  }
  return script;
}

/** A server name is either left out (a random server) or a plain name; anything else is refused. */
function checkName(name) {
  if (name !== undefined && !(typeof name === 'string' && NAME.test(name))) throw refused('That is not a VPN server name.', 'bad-name');
}

function lines(text) {
  return String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** `<script> list` output: one server per line, the active one marked by a leading `* `. */
export function parseList(text) {
  const servers = [];
  let active = null;
  for (const line of lines(text)) {
    const m = /^(\*\s+)?(\S+)/.exec(line);
    if (!m || !NAME.test(m[2])) continue;
    servers.push(m[2]);
    if (m[1]) active = m[2];
  }
  return { servers, active };
}

/**
 * What a rotate run said, from its exit code and output. The `egress IP: OLD -> NEW  (name)` line is printed only
 * after a switch, and the script may still exit 1 then (its last test, "IP did not change", is false): that line
 * means switched, whatever the exit code.
 */
export function parseRotate(code, text) {
  const all = lines(text);
  const moves = all.map((line) => /egress IP:\s*(\S+)\s*->\s*(\S+)\s+\(([^)\s]+)\)/.exec(line)).filter(Boolean);
  if (moves.length) {
    const [, from, to, name] = moves.at(-1);
    const note = all.some((line) => line.includes('IP did not change')) ? 'The exit IP did not change.' : '';
    return { ok: true, from: cut(from), to: cut(to), name: cut(name), note };
  }
  if (code === 0) {
    const stayed = all.map((line) => /^(\S+) is already the active server/.exec(line)).find(Boolean);
    if (stayed) return { ok: true, unchanged: true, name: cut(stayed[1]) };
    // Exit 0 most likely means it did switch: the page says the outcome is unknown, not that nothing happened.
    return { ok: false, unknown: true, error: 'The switch ended without saying which server it is on.' };
  }
  // Only the script's own reasons are passed on; other output (wg-quick, the shell) stays on the machine.
  const warning = all.filter((line) => line.startsWith('[!]')).at(-1);
  if (warning) return { ok: false, error: cut(warning.replace(/^\[!\]\s*/, '')) };
  // "no such config: zz (try: <script path> list)": only the name is shown, never the path.
  const missing = all.map((line) => /^no such config: ([a-z0-9-]{1,32})( \(try: .*\))?$/.exec(line)).filter(Boolean).at(-1);
  if (missing) return { ok: false, error: `no such config: ${missing[1]}` };
  if (all.includes('no other config to rotate to')) return { ok: false, error: 'no other config to rotate to' };
  return { ok: false, error: 'The switch failed.' };
}

/**
 * The one rotate command: the script's output goes to a log on the machine, so the switch finishes even if the
 * connection drops; the log is then printed and the script's exit code returned. The old log is removed first and
 * the new one is created private, so a failed mkdir or redirect never shows an earlier run's reason as this one's.
 * The umask is set only in the subshell that creates the log: the script itself runs with the usual one.
 */
export function rotateCommand(script, name) {
  checkName(name);
  const run = name === undefined ? `${safeScript(script)} rotate` : `${safeScript(script)} rotate ${name}`;
  return `mkdir -p ~/.cache/lab-console && rm -f ${LOG} && (umask 077 && : > ${LOG}) && ${run} > ${LOG} 2>&1; code=$?; cat ${LOG} 2>/dev/null; exit $code`;
}

/** True for a dotted IPv4 address or an IPv6 one made only of hex digits and colons. */
function looksLikeIp(text) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(text) || (text.length <= 39 && text.includes(':') && /^[0-9A-Fa-f:]+$/.test(text));
}

export class Vpn {
  constructor(config, remote, { now = Date.now } = {}) {
    this.config = config;
    this.remote = remote;
    this.now = now;
    // host id -> { until, unseen }: until is null while the switch may still be running; unseen is set once the
    // switch was answered as not finished, after which an end is not trusted (it may be only this side closing).
    this.locks = new Map();
  }

  /** The machine and its checked script; refuses an unknown machine or one without VPN controls. */
  #machine(hostId) {
    const host = this.config.hosts.find((h) => h.id === hostId);
    if (!host) throw refused('No such machine.', 'unknown');
    if (!host.vpn) throw refused(`${host.label} has no VPN controls.`, 'no-vpn');
    return { host, script: safeScript(host.vpn.script) };
  }

  /** The server list, read fresh; rejects in plain words when it could not be read. */
  async #list(host, script) {
    const result = await this.remote.exec(host.id, `${script} list`, { timeoutMs: SHORT_MS });
    const list = result.ended && result.code === 0 ? parseList(result.stdout) : { servers: [] };
    if (!list.servers.length) throw new Error(`The VPN server list on ${host.label} could not be read.`);
    return list;
  }

  async info(hostId) {
    const { host, script } = this.#machine(hostId);
    const { servers, active } = await this.#list(host, script);
    let ip = null;
    try {
      const result = await this.remote.exec(host.id, `${script} ip`, { timeoutMs: SHORT_MS });
      const text = result.ended && result.code === 0 ? result.stdout.trim() : '';
      if (looksLikeIp(text)) ip = text;
    } catch {
      // The list was read; an exit IP that could not be had is shown as unknown.
    }
    return { servers, active, ip };
  }

  #busy(hostId) {
    const lock = this.locks.get(hostId);
    return Boolean(lock) && (lock.until === null || this.now() < lock.until);
  }

  #release(hostId, lock) {
    if (this.locks.get(hostId) === lock) this.locks.delete(hostId);
  }

  /** Switches the machine's VPN to `name`, or to a random server when no name is given. */
  async rotate(hostId, name) {
    const { host, script } = this.#machine(hostId);
    checkName(name);
    if (this.#busy(host.id)) throw refused('A switch is already under way.', 'busy');
    const lock = { until: null, unseen: false };
    this.locks.set(host.id, lock);
    let result;
    try {
      if (name !== undefined && !(await this.#list(host, script)).servers.includes(name)) {
        throw refused(`${host.label} has no VPN server by that name.`, 'bad-name');
      }
      result = await this.remote.exec(host.id, rotateCommand(script, name), {
        timeoutMs: ROTATE_MS,
        onEnd: () => lock.unseen || this.#release(host.id, lock),
      });
    } catch (e) {
      this.#release(host.id, lock);
      throw e;
    }
    if (result.ended) {
      this.#release(host.id, lock);
      return parseRotate(result.code, result.stdout);
    }
    // The switch may still be running on the machine: hold the lock for HOLD_MS after this call returns, whatever
    // ends are reported meanwhile. An end reported just before this line is not trusted either.
    lock.unseen = true;
    if (!this.locks.has(host.id)) this.locks.set(host.id, lock);
    const status = await this.#status(host, script);
    if (this.locks.get(host.id) === lock) lock.until = this.now() + HOLD_MS;
    return { ok: false, unknown: true, error: UNKNOWN, status };
  }

  /** The `egress IP: …` line of a status run, or null when there is none. */
  async #status(host, script) {
    try {
      const result = await this.remote.exec(host.id, `${script} status`, { timeoutMs: SHORT_MS });
      const line = lines(result.stdout).map((l) => /egress IP:.*$/.exec(l)).filter(Boolean).at(-1);
      return line ? cut(line[0]) : null;
    } catch {
      return null;
    }
  }
}
