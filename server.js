// Lab console: serves one local page with SSH terminals in tabs.
// Listens on 127.0.0.1 only. See lib/auth.js for how requests are checked.
import { exec, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'ssh2';
import { WebSocketServer } from 'ws';
import { COOKIE, fromThisPage, hasSession, localHost, newSecret, sameSecret } from './lib/auth.js';
import { loadConfig } from './lib/config.js';
import { Endpoints } from './lib/endpoint.js';
import { Files } from './lib/files.js';
import { HostKeys } from './lib/hostkeys.js';
import { Monitor } from './lib/monitor.js';
import { Remote } from './lib/remote.js';
import { sshOptions } from './lib/ssh.js';
import { Vpn } from './lib/vpn.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const FILES = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['public/app.css', 'text/css; charset=utf-8'],
  '/paste.js': ['public/paste.cjs', 'text/javascript; charset=utf-8'],
  '/dash.js': ['public/dash.cjs', 'text/javascript; charset=utf-8'],
  '/dashboard.js': ['public/dashboard.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.js': ['node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': ['node_modules/@xterm/xterm/css/xterm.css', 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript; charset=utf-8'],
};

/** Resolves true when something accepts a TCP connection on host:port within the timeout. */
export function reachable(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (up) => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// An endpoint name as Hugging Face allows them; anything else is refused before the registry is asked.
const ENDPOINT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// How a refused VPN request is answered; any other failure is 502.
const VPN_STATUS = { busy: 409, 'bad-name': 400, 'no-vpn': 404, unknown: 404 };

// What a machine looks like with no monitor to ask.
const NO_FIGURES = { up: false, reason: null, notice: null, lastSeen: null, available: true, latest: null, history: { at: [], cpu: [], mem: [], down: [], up: [], gpus: [] } };

export function createApp(config, { secret = newSecret(), hostKeys, endpoints = null, files = new Files(config, hostKeys), reveal = openFolder, monitor = null, remote = null, vpn = null } = {}) {
  const port = config.port;
  const send = (res, status, body, type = 'text/plain; charset=utf-8', extra = {}) => {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'",
      ...extra,
    });
    res.end(body);
  };
  const json = (res, status, value) => send(res, status, JSON.stringify(value), 'application/json');

  const snapshot = () => (monitor ? monitor.snapshot() : {});

  async function state(fresh = false) {
    const snap = snapshot();
    // A machine the monitor is talking to is up; otherwise its SSH port is tried.
    const up = async (h) => Boolean(snap[h.id]?.up) || (await reachable(h.host, h.port));
    const [hosts, rows] = await Promise.all([
      Promise.all(config.hosts.map(async (h) => ({ id: h.id, label: h.label, up: await up(h) }))),
      endpoints ? endpoints.all({ fresh }) : [],
    ]);
    return { hosts, endpoints: rows };
  }

  /** The Dashboard's figures for every machine, in config order. */
  function metrics() {
    const snap = snapshot();
    return { hosts: config.hosts.map((h) => ({ id: h.id, label: h.label, vpn: Boolean(h.vpn), ...(snap[h.id] || NO_FIGURES) })) };
  }

  /** The endpoint name from the path, decoded, or null when it is not a plain name. */
  function endpointName(raw) {
    try {
      const name = decodeURIComponent(raw);
      return ENDPOINT_NAME.test(name) ? name : null;
    } catch {
      return null;
    }
  }

  /** The request's address, or null when it cannot be read (a path such as //a:b). */
  function parse(req) {
    try {
      return new URL(req.url, `http://127.0.0.1:${port}`);
    } catch {
      return null;
    }
  }

  // Any failure no route expected is answered, never left as an unhandled rejection.
  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch {
      if (!res.headersSent) send(res, 500, 'Something went wrong.');
      else res.destroy();
    }
  });

  async function handle(req, res) {
    const url = parse(req);
    if (!url) return send(res, 400, 'Bad request');
    if (!localHost(req, port)) return send(res, 403, 'Forbidden');

    // The printed link carries the secret once; it is swapped for a cookie so it does not stay in the address bar.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('k')) {
      if (!sameSecret(url.searchParams.get('k'), secret)) return send(res, 403, 'That link is not valid for this run.');
      return send(res, 302, '', 'text/plain', {
        'Set-Cookie': `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/`,
        Location: '/',
      });
    }
    if (!hasSession(req, secret)) {
      return send(res, 403, 'Open the link that Lab console printed when it started.');
    }

    if (req.method === 'GET' && FILES[url.pathname]) {
      const [file, type] = FILES[url.pathname];
      return send(res, 200, fs.readFileSync(path.join(ROOT, file)), type);
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, await state(url.searchParams.get('fresh') === '1'));
    if (req.method === 'GET' && url.pathname === '/api/metrics') return json(res, 200, metrics());

    const action = /^\/api\/endpoint\/([^/]+)\/(pause|resume)$/.exec(url.pathname);
    if (req.method === 'POST' && action) {
      if (!fromThisPage(req, port)) return send(res, 403, 'Forbidden');
      const name = endpointName(action[1]);
      if (!name || !endpoints) return json(res, 404, { error: 'There is no endpoint by that name.' });
      try {
        return json(res, 200, await endpoints.act(name, action[2]));
      } catch (e) {
        return json(res, e.code === 'unknown' ? 404 : 502, { error: e.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/vpn') {
      const host = vpnHost(url.searchParams.get('host'));
      if (!host) return json(res, 404, { error: 'That machine has no VPN controls.' });
      try {
        return json(res, 200, await vpn.info(host.id));
      } catch (e) {
        return json(res, VPN_STATUS[e.code] || 502, { error: e.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/vpn/rotate') {
      if (!fromThisPage(req, port)) return send(res, 403, 'Forbidden');
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'The request was not understood.' });
      const host = vpnHost(body.host);
      if (!host) return json(res, 404, { error: 'That machine has no VPN controls.' });
      try {
        // No name means a random server; any name given is checked against the machine's list before use.
        return json(res, 200, await vpn.rotate(host.id, body.name));
      } catch (e) {
        return json(res, VPN_STATUS[e.code] || 502, { error: e.message });
      }
    }

    if (url.pathname === '/api/files' && req.method === 'GET') {
      const hostId = url.searchParams.get('host');
      if (!knownHost(hostId)) return json(res, 404, { error: 'No such machine.' });
      try {
        return json(res, 200, await files.list(hostId, url.searchParams.get('path') || ''));
      } catch (e) {
        return json(res, 502, { error: e.message });
      }
    }
    if (req.method === 'POST' && (url.pathname === '/api/files/download' || url.pathname === '/api/files/reveal')) {
      if (!fromThisPage(req, port)) return send(res, 403, 'Forbidden');
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'The request was not understood.' });
      if (!knownHost(body.host)) return json(res, 404, { error: 'No such machine.' });
      if (url.pathname === '/api/files/reveal') {
        // The folder comes from the config and the machine's id, never from the page.
        const folder = files.folder(body.host);
        fs.mkdirSync(folder, { recursive: true });
        reveal(folder);
        return json(res, 200, { folder });
      }
      return download(res, body.host, body.path);
    }
    return send(res, 404, 'Not found');
  }

  const knownHost = (id) => typeof id === 'string' && config.hosts.some((h) => h.id === id);
  /** The machine with this id if it has VPN controls and there is a runner for them, else null. */
  const vpnHost = (id) => (vpn && config.hosts.find((h) => h.id === id && h.vpn)) || null;

  /** Reads a small JSON body. Resolves null when it is too large or not JSON. */
  function readJson(req) {
    return new Promise((resolve) => {
      let text = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        text += chunk;
        if (text.length > 65536) {
          resolve(null);
          req.destroy();
        }
      });
      req.on('end', () => {
        try {
          const value = JSON.parse(text);
          resolve(value && typeof value === 'object' ? value : null);
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  /** Copies a file to this computer, answering with one JSON object per line: progress, then the result or an error. */
  async function download(res, hostId, remotePath) {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const line = (value) => res.write(`${JSON.stringify(value)}\n`);
    let last = 0;
    try {
      const saved = await files.download(hostId, remotePath, (received, size) => {
        if (Date.now() - last < 150) return;
        last = Date.now();
        line({ received, size });
      });
      line({ saved: saved.name, folder: saved.folder, size: saved.size });
    } catch (e) {
      line({ error: e.message });
    }
    res.end();
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, socket, head) => {
    const url = parse(req);
    if (!url) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const host = config.hosts.find((h) => h.id === url.searchParams.get('host'));
    const allowed = url.pathname === '/term' && localHost(req, port) && fromThisPage(req, port) && hasSession(req, secret);
    if (!allowed || !host) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => openTerminal(ws, host));
  });

  function openTerminal(ws, host) {
    const ssh = new Client();
    let stream = null;
    let size = { cols: 80, rows: 24 };
    const note = (text) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ note: text }));
    const close = () => {
      ssh.end();
      if (ws.readyState === ws.OPEN) ws.close();
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (typeof msg.input === 'string') stream?.write(msg.input);
      if (Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) {
        size = { cols: Math.min(Math.max(msg.cols, 2), 500), rows: Math.min(Math.max(msg.rows, 2), 300) };
        stream?.setWindow(size.rows, size.cols, 0, 0);
      }
    });
    ws.on('close', () => ssh.end());

    ssh.on('ready', () => {
      ssh.shell({ term: 'xterm-256color', ...size }, (err, s) => {
        if (err) {
          note(`Could not start a shell: ${err.message}`);
          return close();
        }
        stream = s;
        s.on('data', (chunk) => ws.readyState === ws.OPEN && ws.send(chunk, { binary: true }));
        s.stderr.on('data', (chunk) => ws.readyState === ws.OPEN && ws.send(chunk, { binary: true }));
        s.on('close', close);
      });
    });
    ssh.on('error', (err) => {
      note(`Connection to ${host.label} failed: ${err.message}`);
      close();
    });
    ssh.on('close', close);

    let options;
    try {
      options = sshOptions(host, hostKeys, note);
    } catch (e) {
      note(e.message);
      return close();
    }
    ssh.connect(options);
  }

  server.on('close', () => {
    files.close();
    monitor?.stop();
    remote?.close();
  });
  return { server, secret, state };
}

/** Shows a folder in the system's file manager. */
function openFolder(folder) {
  const program = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  execFile(program, [folder], () => {});
}

// Started directly: load the config, listen, print the link and open it.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let config;
  try {
    config = loadConfig(path.join(ROOT, 'config.json'));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const hostKeys = new HostKeys(path.join(ROOT, 'known-hosts.json'));
  // A machine's first-connection note is printed here once, so it shows in the window that started the console.
  const remote = new Remote(config, hostKeys, undefined, { onNotice: (text) => console.log(text) });
  const monitor = new Monitor(config, remote);
  const app = createApp(config, { hostKeys, endpoints: new Endpoints(config), monitor, remote, vpn: new Vpn(config, remote) });
  app.server.listen(config.port, '127.0.0.1', () => {
    monitor.start();
    const link = `http://127.0.0.1:${config.port}/?k=${app.secret}`;
    console.log(`Lab console is running. Open:\n  ${link}\nClose this window to stop it.`);
    if (!process.argv.includes('--no-open')) {
      const opener = process.platform === 'win32' ? `start "" "${link}"` : process.platform === 'darwin' ? `open "${link}"` : `xdg-open "${link}"`;
      exec(opener, () => {});
    }
  });
  app.server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Is Lab console already running?` : e.message);
    process.exit(1);
  });
}
