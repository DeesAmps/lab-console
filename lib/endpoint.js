// Status, pause and resume for Hugging Face Inference Endpoints.
// Tokens are read from their files on every call and are never sent to the browser.
import fs from 'node:fs';

const API = 'https://api.endpoints.huggingface.cloud/v2/endpoint';
const BILLING = ['running', 'initializing', 'pending', 'updating'];
const MOVING = ['initializing', 'pending', 'updating'];
const LIST_EVERY = 60000;
const MOVING_EVERY = 5000; // while an endpoint is on its way to another state, look more often

/** One authorised request to Hugging Face. A failure names the status only, never the token. */
async function ask(fetchImpl, url, tokenFile, method) {
  let token;
  try {
    token = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    // The system's message names the file's full path: the page is told only what is wrong.
    throw new Error('The Hugging Face token file could not be read.');
  }
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Hugging Face answered ${res.status}`);
  return res.json();
}

export class Endpoint {
  constructor({ namespace, name, tokenFile, pricePerHour, label }, fetchImpl = fetch) {
    this.url = `${API}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
    this.namespace = namespace;
    this.name = name;
    this.label = label || name;
    this.tokenFile = tokenFile;
    this.pricePerHour = pricePerHour;
    this.fetch = fetchImpl;
  }

  call(method, suffix = '') {
    return ask(this.fetch, this.url + suffix, this.tokenFile, method);
  }

  /** What the page shows: the state, whether money is being spent, and nothing secret. */
  summarise(body) {
    const state = body?.status?.state ?? 'unknown';
    return {
      name: this.name,
      label: this.label,
      state,
      message: body?.status?.message ?? '',
      billing: BILLING.includes(state),
      pricePerHour: this.pricePerHour,
    };
  }

  async status() {
    return this.summarise(await this.call('GET'));
  }

  async pause() {
    return this.summarise(await this.call('POST', '/pause'));
  }

  async resume() {
    return this.summarise(await this.call('POST', '/resume'));
  }
}

/** The items of a list answer: { items: [...] } or a bare array. */
function itemsOf(body) {
  const list = Array.isArray(body) ? body : body?.items;
  if (!Array.isArray(list)) throw new Error('Hugging Face sent a list that could not be read');
  return list.filter((item) => typeof item?.name === 'string' && item.name);
}

const unknown = (name) => Object.assign(new Error(`There is no endpoint called ${name} that can be acted on.`), { code: 'unknown' });

/**
 * Every endpoint the page shows: the configured ones in config order, then the others that the
 * same accounts hold, by name. One list call per namespace and token file answers for all of them.
 */
export class Endpoints {
  constructor(config, fetchImpl = fetch, now = Date.now) {
    this.fetch = fetchImpl;
    this.now = now;
    this.discover = config.discoverEndpoints !== false;
    this.configured = config.endpoints.map((e) => new Endpoint(e, fetchImpl));
    this.groups = [];
    for (const endpoint of this.configured) {
      let group = this.groups.find((g) => g.namespace === endpoint.namespace && g.tokenFile === endpoint.tokenFile);
      if (!group) {
        group = { namespace: endpoint.namespace, tokenFile: endpoint.tokenFile, members: [], discovered: [], answer: null };
        this.groups.push(group);
      }
      group.members.push(endpoint);
    }
    this.seen = new Map(); // "namespace/name" -> { state, since }
    this.targets = new Map(); // name -> { endpoint, group, discovered } for the rows that can be acted on
  }

  /** The rows, from answers at most a minute old unless fresh is asked for. */
  async all({ fresh = false } = {}) {
    const answers = await Promise.all(this.groups.map((g) => this.answer(g, fresh)));
    const own = new Map(answers.flatMap((a) => a.own).map((entry) => [entry.endpoint, entry]));
    const entries = this.configured.map((endpoint) => own.get(endpoint));
    const keys = new Set(entries.map((e) => `${e.row.namespace}/${e.row.name}`));
    const others = [];
    for (const entry of answers.flatMap((a) => a.discovered)) {
      const key = `${entry.row.namespace}/${entry.row.name}`;
      if (keys.has(key)) continue;
      keys.add(key);
      others.push(entry);
    }
    others.sort((a, b) => a.row.name.localeCompare(b.row.name) || a.row.namespace.localeCompare(b.row.namespace));

    // A name held in two namespaces can only be acted on in the first place it appears: the configured one.
    this.targets = new Map();
    return [...entries, ...others].map((entry) => {
      const actionable = !this.targets.has(entry.row.name);
      if (actionable) this.targets.set(entry.row.name, entry);
      return { ...entry.row, actionable };
    });
  }

  /** Pauses or resumes one endpoint by name and returns its new row. */
  async act(name, action) {
    if (action !== 'pause' && action !== 'resume') throw unknown(name);
    await this.all();
    const target = this.targets.get(name);
    if (!target) throw unknown(name);
    const summary = await target.endpoint[action]();
    target.group.answer = null; // the next look asks again, so the change shows at once
    return { ...this.row(target.endpoint, summary, target.discovered), actionable: true };
  }

  /** One group's entries, kept for a minute, or 5 s while one of them is moving; concurrent callers share one request. */
  answer(group, fresh) {
    const at = this.now();
    const cached = group.answer;
    const lifetime = cached?.moving ? MOVING_EVERY : LIST_EVERY;
    if (fresh || !cached || at - cached.at >= lifetime) {
      const answer = { at, moving: false };
      answer.promise = this.ask(group).then((result) => {
        answer.moving = [...result.own, ...result.discovered].some((entry) => MOVING.includes(entry.row.state));
        return result;
      });
      group.answer = answer;
    }
    return group.answer.promise;
  }

  async ask(group) {
    if (this.discover) {
      try {
        const items = itemsOf(await ask(this.fetch, `${API}/${encodeURIComponent(group.namespace)}`, group.tokenFile, 'GET'));
        const byName = new Map(items.map((item) => [item.name, item]));
        const own = group.members.map((endpoint) =>
          byName.has(endpoint.name)
            ? this.entry(group, endpoint, endpoint.summarise(byName.get(endpoint.name)), false)
            : this.offline(group, endpoint, 'not found in this account'),
        );
        group.discovered = items
          .filter((item) => !group.members.some((m) => m.name === item.name))
          .map((item) => {
            const endpoint = new Endpoint({ namespace: group.namespace, name: item.name, tokenFile: group.tokenFile, pricePerHour: null }, this.fetch);
            return this.entry(group, endpoint, endpoint.summarise(item), true);
          });
        return { own, discovered: group.discovered };
      } catch {
        // Fall through: each configured endpoint asks for itself, and the last discovered rows are kept as stale.
      }
    }
    const own = await Promise.all(
      group.members.map(async (endpoint) => {
        try {
          return this.entry(group, endpoint, await endpoint.status(), false);
        } catch (e) {
          return this.offline(group, endpoint, e.message);
        }
      }),
    );
    const discovered = group.discovered.map((entry) => ({ ...entry, row: { ...entry.row, stale: true } }));
    return { own, discovered };
  }

  entry(group, endpoint, summary, discovered) {
    return { endpoint, group, discovered, row: this.row(endpoint, summary, discovered) };
  }

  offline(group, endpoint, message) {
    return this.entry(group, endpoint, { ...endpoint.summarise({}), state: 'offline', message, billing: false }, false);
  }

  /** A row for the page; since is when this process first saw the current state. */
  row(endpoint, summary, discovered) {
    const key = `${endpoint.namespace}/${endpoint.name}`;
    const last = this.seen.get(key);
    const since = last && last.state === summary.state ? last.since : this.now();
    this.seen.set(key, { state: summary.state, since });
    return {
      name: summary.name,
      label: summary.label,
      namespace: endpoint.namespace,
      state: summary.state,
      message: summary.message,
      billing: summary.billing,
      pricePerHour: summary.pricePerHour ?? null,
      discovered,
      stale: false,
      since,
      actionable: false,
    };
  }
}
