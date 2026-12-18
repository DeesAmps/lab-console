// Loads and checks config.json. Secrets are never in the config: it only names the files that hold them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Expands a leading "~" to the home directory. */
export function expandHome(p) {
  if (typeof p !== 'string') return p;
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p;
}

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SCRIPT_PATH = /^\/[A-Za-z0-9._\/-]+$/;
// The same pattern the endpoint routes accept, so a configured endpoint can always be acted on.
const ENDPOINT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Checks the optional vpn opt-in of one machine. Returns { script } or null. */
function checkVpn(vpn, where) {
  if (vpn === undefined || vpn === null) return null;
  const script = vpn.script;
  const safe = typeof script === 'string' && SCRIPT_PATH.test(script) && !script.split('/').includes('..');
  if (!safe) throw new Error(`${where}.vpn.script must be an absolute path with only letters, digits and . _ - /`);
  return { script };
}

/** Checks the endpoint list. The old single "endpoint" key still counts as a list of one. */
function checkEndpoints(raw) {
  if (raw.endpoint && raw.endpoints) throw new Error('use either endpoint or endpoints, not both');
  const list = raw.endpoints ?? (raw.endpoint ? [raw.endpoint] : []);
  if (!Array.isArray(list)) throw new Error('endpoints must be a list');
  const seen = new Set();
  return list.map((e, i) => {
    const where = `endpoints[${i}]`;
    if (!e || typeof e !== 'object') throw new Error(`${where} must be an object`);
    for (const key of ['namespace', 'name', 'tokenFile']) {
      if (typeof e[key] !== 'string' || !e[key]) throw new Error(`${where}.${key} is required`);
    }
    if (!ENDPOINT_NAME.test(e.name)) throw new Error(`${where}.name must be letters, digits and . _ - (at most 64, starting with a letter or digit)`);
    // Names must be unique, whatever the namespace: the page acts on an endpoint by its name.
    if (seen.has(e.name)) throw new Error(`${where} "${e.name}" is listed twice`);
    seen.add(e.name);
    return { namespace: e.namespace, name: e.name, tokenFile: expandHome(e.tokenFile), pricePerHour: Number(e.pricePerHour) || null, label: e.label || e.name };
  });
}

/** Returns a checked copy of a parsed config, or throws an Error that says what is wrong. */
export function checkConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('config must be a JSON object');
  const port = raw.port ?? 7681;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be a number from 1 to 65535');
  if (!Array.isArray(raw.hosts) || raw.hosts.length === 0) throw new Error('hosts must list at least one machine');

  const seen = new Set();
  const hosts = raw.hosts.map((h, i) => {
    const where = `hosts[${i}]`;
    if (!h || typeof h !== 'object') throw new Error(`${where} must be an object`);
    if (!ID.test(h.id ?? '')) throw new Error(`${where}.id must be lowercase letters, digits and dashes`);
    if (seen.has(h.id)) throw new Error(`${where}.id "${h.id}" is used twice`);
    seen.add(h.id);
    for (const key of ['host', 'username', 'keyFile']) {
      if (typeof h[key] !== 'string' || !h[key]) throw new Error(`${where}.${key} is required`);
    }
    const sshPort = h.port ?? 22;
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw new Error(`${where}.port is not a valid port`);
    return { id: h.id, label: h.label || h.id, host: h.host, port: sshPort, username: h.username, keyFile: expandHome(h.keyFile), vpn: checkVpn(h.vpn, where) };
  });

  const endpoints = checkEndpoints(raw);
  const discoverEndpoints = raw.discoverEndpoints ?? true;
  if (typeof discoverEndpoints !== 'boolean') throw new Error('discoverEndpoints must be true or false');
  const downloads = raw.downloads ?? '~/Downloads/lab-console';
  if (typeof downloads !== 'string' || !downloads) throw new Error('downloads must be a folder path');
  return { port, hosts, endpoints, discoverEndpoints, downloads: path.resolve(expandHome(downloads)) };
}

export function loadConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`No config found at ${file}. Copy config.example.json to config.json and edit it.`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`config.json is not valid JSON: ${e.message}`);
  }
  return checkConfig(raw);
}
