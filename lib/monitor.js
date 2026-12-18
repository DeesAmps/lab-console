// Figures for each configured machine: every few seconds one fixed command is run over the kept connection,
// its answer is read into numbers, and the last samples are kept for the Dashboard's graphs.

/** The one command that is run. Nothing from the config or the page is put into it. */
export const SAMPLE_COMMAND = "sh -c '" + [
  'echo @@stat', 'head -n 1 /proc/stat',
  'echo @@mem', 'cat /proc/meminfo',
  'echo @@load', 'cat /proc/loadavg',
  'echo @@uptime', 'cat /proc/uptime',
  'echo @@net', 'cat /proc/net/dev',
  'echo @@df', 'df -P -B1 /',
  'echo @@gpu', 'timeout 3 nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null',
].join('; ') + "'";

const MISSES_BEFORE_DOWN = 3;
const NOTICE_MS = 60000; // a first-connection notice is shown this long, then dropped
const KIB = 1024;
const MIB = 1024 * 1024;

/** Splits the answer at its marker lines: { stat: [lines], mem: [lines], … }. */
function sections(text) {
  const parts = {};
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const marker = /^@@([a-z]+)$/.exec(line.trim());
    if (marker) parts[(current = marker[1])] = [];
    else if (current) parts[current].push(line);
  }
  return parts;
}

/** A whole number or decimal written out in full, else NaN. */
const number = (text) => (/^-?\d+(\.\d+)?$/.test(String(text).trim()) ? Number(text) : NaN);

function readCpu(lines = []) {
  const fields = (lines[0] || '').trim().split(/\s+/);
  if (fields[0] !== 'cpu') return null;
  const values = fields.slice(1, 9).map(number);
  if (values.length < 4 || values.some(Number.isNaN)) return null;
  const total = values.reduce((a, b) => a + b, 0);
  const idle = values[3] + (values[4] || 0);
  return { busy: total - idle, total };
}

function readMem(lines = []) {
  const kb = {};
  for (const line of lines) {
    const m = /^(\w+):\s+(\d+)\s*kB$/.exec(line.trim());
    if (m) kb[m[1]] = Number(m[2]);
  }
  if (!(kb.MemTotal > 0) || kb.MemAvailable === undefined) return null;
  return { used: (kb.MemTotal - kb.MemAvailable) * KIB, total: kb.MemTotal * KIB };
}

const firstNumber = (lines = []) => {
  const value = number((lines[0] || '').trim().split(/\s+/)[0]);
  return Number.isNaN(value) ? null : value;
};

/** Bytes received and sent on every interface but lo. */
function readNet(lines = []) {
  let rx = 0;
  let tx = 0;
  let seen = false;
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const values = line.slice(colon + 1).trim().split(/\s+/).map(number);
    if (!name || name.includes('|') || values.length < 9 || Number.isNaN(values[0]) || Number.isNaN(values[8])) continue;
    seen = true;
    if (name === 'lo') continue;
    rx += values[0];
    tx += values[8];
  }
  return seen ? { rx, tx } : null;
}

/** The root filesystem, from `df -P -B1 /`: the line after the header ends "blocks used available capacity mount". */
function readDisk(lines = []) {
  const fields = (lines.filter((l) => l.trim())[1] || '').trim().split(/\s+/);
  if (fields.length < 6) return null;
  const total = number(fields.at(-5));
  const used = number(fields.at(-4));
  return Number.isNaN(total) || Number.isNaN(used) ? null : { used, total };
}

/** One GPU per csv row; a field nvidia-smi cannot tell ([N/A]) is null, and the GPU is kept. */
function readGpus(lines = []) {
  const gpus = [];
  for (const line of lines) {
    const fields = line.split(',').map((f) => f.trim());
    if (fields.length !== 5 || !fields[0]) continue;
    const [util, memUsed, memTotal, temp] = fields.slice(1).map((f) => {
      const value = number(f);
      return Number.isNaN(value) ? null : value;
    });
    gpus.push({
      name: fields[0],
      util,
      memUsed: memUsed === null ? null : memUsed * MIB,
      memTotal: memTotal === null ? null : memTotal * MIB,
      temp,
    });
  }
  return gpus;
}

/** Reads SAMPLE_COMMAND's answer into numbers (bytes, seconds). Null when the CPU or memory part is missing or unreadable. */
export function parseSample(text) {
  const parts = sections(text);
  const cpu = readCpu(parts.stat);
  const mem = readMem(parts.mem);
  if (!cpu || !mem) return null;
  return {
    cpu,
    mem,
    load: firstNumber(parts.load),
    uptime: firstNumber(parts.uptime),
    net: readNet(parts.net),
    disk: readDisk(parts.df),
    gpus: readGpus(parts.gpu),
  };
}

/** Bytes per second between two counter readings; null when there is no earlier one or it went backwards. */
function rate(before, after, seconds) {
  if (before == null || after == null || !(seconds > 0) || after < before) return null;
  return (after - before) / seconds;
}

/** The figures shown for one sample. CPU percent and network rates need the previous sample. */
export function figures(prev, prevAt, raw, at) {
  let cpu = null;
  if (prev) {
    const busy = raw.cpu.busy - prev.cpu.busy;
    const total = raw.cpu.total - prev.cpu.total;
    if (total > 0 && busy >= 0) cpu = Math.min(100, (100 * busy) / total);
  }
  const seconds = prev ? (at - prevAt) / 1000 : 0;
  return {
    at,
    cpu,
    mem: raw.mem,
    load: raw.load,
    uptime: raw.uptime,
    net: { down: rate(prev?.net?.rx, raw.net?.rx, seconds), up: rate(prev?.net?.tx, raw.net?.tx, seconds) },
    disk: raw.disk,
    gpus: raw.gpus,
  };
}

const emptyHistory = () => ({ at: [], cpu: [], mem: [], down: [], up: [], gpus: [] });

export class Monitor {
  constructor(config, remote, { intervalMs = 5000, timeoutMs = 4000, keep = 120, now = Date.now } = {}) {
    this.config = config;
    this.remote = remote;
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.keep = keep;
    this.now = now;
    this.timer = null;
    this.machines = new Map();
    for (const host of config.hosts) {
      this.machines.set(host.id, { up: false, reason: null, notice: null, lastSeen: null, available: true, latest: null, prev: null, prevAt: null, busy: false, stuck: null, missed: 0, history: emptyHistory() });
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(() => {}), this.intervalMs);
    this.timer.unref();
    this.tick().catch(() => {});
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** One round over all machines. A machine whose previous sample is still running is skipped. */
  async tick() {
    await Promise.all(this.config.hosts.map((host) => this.#sample(host.id)));
  }

  async #sample(hostId) {
    const m = this.machines.get(hostId);
    if (m.busy) return;
    // A late sample is still running on the machine: no second one is started beside it,
    // unless its connection is gone (then it cannot be waited for any more).
    if (m.stuck) {
      if (this.remote.connected(hostId)) return this.#missed(m, hostId);
      m.stuck = null;
    }
    m.busy = true;
    const run = { closed: false };
    const onEnd = () => {
      run.closed = true;
      if (m.stuck === run) m.stuck = null;
    };
    let result;
    try {
      result = await this.remote.exec(hostId, SAMPLE_COMMAND, { timeoutMs: this.timeoutMs, onEnd });
    } catch (e) {
      m.up = false;
      // The remote keeps the real reason (a refused host key, an unreadable key file, ...) across its waits.
      m.reason = this.remote.problem?.(hostId) || e.message;
      return;
    } finally {
      m.busy = false;
    }
    if (!result.ended) {
      // Too late: this sample is skipped, not waited for.
      if (!run.closed) m.stuck = run;
      return this.#missed(m, hostId);
    }
    const at = this.now();
    m.missed = 0;
    m.up = true;
    m.reason = null;
    m.lastSeen = at;
    const raw = parseSample(result.stdout);
    m.available = Boolean(raw);
    if (!raw) return;
    m.latest = figures(m.prev, m.prevAt, raw, at);
    m.prev = raw;
    m.prevAt = at;
    this.#record(m.history, m.latest);
  }

  /** A sample that did not arrive. After MISSES_BEFORE_DOWN in a row the machine counts as down until one arrives. */
  #missed(m, hostId) {
    m.missed++;
    m.up = m.missed < MISSES_BEFORE_DOWN && this.remote.connected(hostId);
    if (!m.up) {
      const late = m.missed === 1 ? 'The last sample' : `The last ${m.missed} samples`;
      m.reason = this.remote.problem?.(hostId) || `${late} did not arrive in time.`;
    }
  }

  /** The remote's first-connection notice for the machine, for NOTICE_MS from when a snapshot first carried it. */
  #notice(m, hostId) {
    const text = this.remote.notice?.(hostId) ?? null;
    if (!m.notice || m.notice.text !== text) m.notice = text ? { text, since: this.now() } : null;
    return m.notice && this.now() - m.notice.since < NOTICE_MS ? m.notice.text : null;
  }

  #record(history, f) {
    history.at.push(f.at);
    history.cpu.push(f.cpu);
    history.mem.push((100 * f.mem.used) / f.mem.total);
    history.down.push(f.net.down);
    history.up.push(f.net.up);
    // One list of utilisation per GPU, lined up with `at`; a GPU missing from a sample gets null there.
    const count = Math.max(history.gpus.length, f.gpus.length);
    for (let i = 0; i < count; i++) {
      if (!history.gpus[i]) history.gpus[i] = new Array(history.at.length - 1).fill(null);
      history.gpus[i].push(f.gpus[i]?.util ?? null);
    }
    if (history.at.length > this.keep) {
      for (const key of ['at', 'cpu', 'mem', 'down', 'up']) history[key].shift();
      for (const gpu of history.gpus) gpu.shift();
    }
  }

  /** What the Dashboard is sent, per machine. */
  snapshot() {
    const out = {};
    for (const [hostId, m] of this.machines) {
      const h = m.history;
      out[hostId] = {
        up: m.up,
        reason: m.up ? null : m.reason,
        notice: this.#notice(m, hostId),
        lastSeen: m.lastSeen,
        available: m.available,
        latest: m.latest,
        history: { at: [...h.at], cpu: [...h.cpu], mem: [...h.mem], down: [...h.down], up: [...h.up], gpus: h.gpus.map((g) => [...g]) },
      };
    }
    return out;
  }
}
