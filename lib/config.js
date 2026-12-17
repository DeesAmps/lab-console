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
    return { id: h.id, label: h.label || h.id, host: h.host, port: sshPort, username: h.username, keyFile: expandHome(h.keyFile) };
  });

  let endpoint = null;
  if (raw.endpoint) {
    const e = raw.endpoint;
    for (const key of ['namespace', 'name', 'tokenFile']) {
      if (typeof e[key] !== 'string' || !e[key]) throw new Error(`endpoint.${key} is required`);
    }
    endpoint = { namespace: e.namespace, name: e.name, tokenFile: expandHome(e.tokenFile), pricePerHour: Number(e.pricePerHour) || null };
  }
  const downloads = raw.downloads ?? '~/Downloads/lab-console';
  if (typeof downloads !== 'string' || !downloads) throw new Error('downloads must be a folder path');
  return { port, hosts, endpoint, downloads: path.resolve(expandHome(downloads)) };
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
