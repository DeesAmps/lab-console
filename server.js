// Lab console: serves one local page with SSH terminals in tabs.
// Listens on 127.0.0.1 only. See lib/auth.js for how requests are checked.
import { exec } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'ssh2';
import { WebSocketServer } from 'ws';
import { COOKIE, fromThisPage, hasSession, localHost, newSecret, sameSecret } from './lib/auth.js';
import { loadConfig } from './lib/config.js';
import { Endpoint } from './lib/endpoint.js';
import { HostKeys } from './lib/hostkeys.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const FILES = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['public/app.css', 'text/css; charset=utf-8'],
  '/paste.js': ['public/paste.cjs', 'text/javascript; charset=utf-8'],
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

export function createApp(config, { secret = newSecret(), hostKeys, endpoint } = {}) {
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

  async function state() {
    const hosts = await Promise.all(
      config.hosts.map(async (h) => ({ id: h.id, label: h.label, up: await reachable(h.host, h.port) })),
    );
    let ep = null;
    if (endpoint) {
      try {
        ep = await endpoint.status();
      } catch (e) {
        ep = { name: endpoint.name, state: 'unknown', message: e.message, billing: false, pricePerHour: endpoint.pricePerHour };
      }
    }
    return { hosts, endpoint: ep };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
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
    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, await state());

    const action = /^\/api\/endpoint\/(pause|resume)$/.exec(url.pathname);
    if (req.method === 'POST' && action) {
      if (!fromThisPage(req, port)) return send(res, 403, 'Forbidden');
      if (!endpoint) return json(res, 404, { error: 'No endpoint is configured.' });
      try {
        return json(res, 200, await endpoint[action[1]]());
      } catch (e) {
        return json(res, 502, { error: e.message });
      }
    }
    return send(res, 404, 'Not found');
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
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

    let privateKey;
    try {
      privateKey = fs.readFileSync(host.keyFile);
    } catch {
      note(`The key file for ${host.label} could not be read.`);
      return close();
    }
    ssh.connect({
      host: host.host,
      port: host.port,
      username: host.username,
      privateKey,
      readyTimeout: 10000,
      keepaliveInterval: 20000,
      hostVerifier: (key) => {
        const result = hostKeys ? hostKeys.check(host.id, key) : 'known';
        if (result === 'changed') {
          note(`${host.label} presented a different host key than before. Refusing to connect. ` +
            'If the machine was rebuilt, delete its entry from known-hosts.json and try again.');
          return false;
        }
        if (result === 'new') note(`First connection to ${host.label}: its host key is now remembered.`);
        return true;
      },
    });
  }

  return { server, secret, state };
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
  const app = createApp(config, {
    hostKeys: new HostKeys(path.join(ROOT, 'known-hosts.json')),
    endpoint: config.endpoint ? new Endpoint(config.endpoint) : null,
  });
  app.server.listen(config.port, '127.0.0.1', () => {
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
