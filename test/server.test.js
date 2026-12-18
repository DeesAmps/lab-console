import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../server.js';

// A config whose machine is a closed local port, so nothing real is contacted.
function start(t, more = {}) {
  return new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => {
        const config = {
          port,
          downloads: path.join(os.tmpdir(), 'labc-test-downloads'),
          hosts: [
            { id: 'box', label: 'Box', host: '127.0.0.1', port: 1, username: 'me', keyFile: 'missing', vpn: null },
            ...(more.hosts || []),
          ],
        };
        const calls = [];
        const lists = [];
        const row = { name: 'model', label: 'Model', namespace: 'me', state: 'running', message: '', billing: true, pricePerHour: 2.5, discovered: false, stale: false, since: 1, actionable: true };
        const endpoints = {
          rows: [row],
          all: async (options) => (lists.push(options), endpoints.rows),
          act: async (name, action) => {
            calls.push([name, action]);
            if (name !== 'model') throw Object.assign(new Error(`There is no endpoint called ${name}.`), { code: 'unknown' });
            return { ...row, state: 'paused', billing: false };
          },
        };
        const app = createApp(config, { secret: 'test-secret', endpoints, reveal: (folder) => calls.push(folder), monitor: more.monitor, remote: more.remote, vpn: more.vpn });
        app.server.listen(port, '127.0.0.1', () => {
          t.after(() => app.server.close());
          resolve({ port, calls, lists, endpoints, app, base: `http://127.0.0.1:${port}` });
        });
      });
    });
  });
}

const cookie = { Cookie: 'lab_console=test-secret' };

/** A raw request, so headers such as Host can be set freely. */
function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('nothing is served without the secret', async (t) => {
  const { port } = await start(t);
  for (const path of ['/', '/app.js', '/dash.js', '/dashboard.js', '/api/state', '/vendor/xterm.js']) {
    assert.equal((await request(port, { path })).status, 403, path);
  }
  assert.equal((await request(port, { path: '/?k=wrong' })).status, 403);
  assert.equal((await request(port, { path: '/', headers: { Cookie: 'lab_console=wrong' } })).status, 403);
});

test('the printed link swaps the secret for a cookie', async (t) => {
  const { port } = await start(t);
  const res = await request(port, { path: '/?k=test-secret' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/');
  assert.match(res.headers['set-cookie'][0], /^lab_console=test-secret; HttpOnly; SameSite=Strict/);
});

test('with the cookie, the page and its state are served', async (t) => {
  const { port } = await start(t);
  const page = await request(port, { headers: cookie });
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Lab console<\/title>/);
  for (const path of ['/vendor/xterm.js', '/dash.js', '/dashboard.js']) {
    const file = await request(port, { path, headers: cookie });
    assert.equal(file.status, 200, path);
    assert.match(file.headers['content-type'], /^text\/javascript/, path);
  }
  const state = JSON.parse((await request(port, { path: '/api/state', headers: cookie })).body);
  assert.deepEqual(state.hosts, [{ id: 'box', label: 'Box', up: false }]);
  assert.equal(state.endpoints[0].state, 'running');
});

test('a malformed path is answered 400 and the console goes on', async (t) => {
  const { port } = await start(t);
  for (const headers of [{}, cookie]) {
    const res = await request(port, { path: '//a:b', headers });
    assert.equal(res.status, 400);
    assert.equal(res.body, 'Bad request');
  }
  assert.equal((await request(port, { headers: cookie })).status, 200);
});

test('a malformed path in a terminal request is answered 400 and the console goes on', async (t) => {
  const { port } = await start(t);
  const answer = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET //a:b HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    });
    let text = '';
    sock.on('data', (c) => (text += c));
    sock.on('end', () => resolve(text));
    sock.on('error', reject);
  });
  assert.match(answer, /^HTTP\/1\.1 400 Bad Request\r\n/);
  assert.equal((await request(port, { headers: cookie })).status, 200);
});

test('an unexpected failure inside a route is answered 500, not left hanging', async (t) => {
  const { port, endpoints } = await start(t);
  endpoints.all = () => {
    throw new TypeError('boom');
  };
  const res = await request(port, { path: '/api/state', headers: cookie });
  assert.equal(res.status, 500);
  assert.equal(res.body, 'Something went wrong.');
  assert.equal((await request(port, { headers: cookie })).status, 200);
});

test('a request for another host name is refused even with the cookie', async (t) => {
  const { port } = await start(t);
  const res = await request(port, { headers: { ...cookie, Host: `evil.example:${port}` } });
  assert.equal(res.status, 403);
});

test('endpoint actions: by name, from this page only', async (t) => {
  const { port, calls, base } = await start(t);
  const path = '/api/endpoint/model/pause';
  assert.equal((await request(port, { method: 'POST', path, headers: cookie })).status, 403);
  assert.equal((await request(port, { method: 'POST', path, headers: { ...cookie, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request(port, { method: 'POST', path, headers: { Origin: base } })).status, 403);
  assert.deepEqual(calls, []);
  const ok = await request(port, { method: 'POST', path, headers: { ...cookie, Origin: base } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).state, 'paused');
  assert.deepEqual(calls, [['model', 'pause']]);

  const page = { ...cookie, Origin: base };
  const nope = await request(port, { method: 'POST', path: '/api/endpoint/nope/pause', headers: page });
  assert.equal(nope.status, 404);
  assert.match(JSON.parse(nope.body).error, /nope/);
  assert.equal((await request(port, { method: 'POST', path: '/api/endpoint/model/delete', headers: page })).status, 404);
  assert.equal((await request(port, { method: 'POST', path: '/api/endpoint/a%2Fb/resume', headers: page })).status, 404);
  assert.equal((await request(port, { method: 'POST', path: '/api/endpoint/%E0%A4%A/resume', headers: page })).status, 404);
  // Only "nope" reached the registry; the decoded "a/b", the broken name and "delete" were refused before it.
  assert.deepEqual(calls, [['model', 'pause'], ['nope', 'pause']]);
});

test('endpoint actions: a failure at Hugging Face is 502 with its message', async (t) => {
  const { port, base, endpoints } = await start(t);
  endpoints.act = async () => {
    throw new Error('Hugging Face answered 500');
  };
  const res = await request(port, { method: 'POST', path: '/api/endpoint/model/resume', headers: { ...cookie, Origin: base } });
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(res.body), { error: 'Hugging Face answered 500' });
});

test('state lists every endpoint', async (t) => {
  const { port, lists, endpoints } = await start(t);
  const body = JSON.parse((await request(port, { path: '/api/state', headers: cookie })).body);
  assert.deepEqual(body.endpoints, endpoints.rows);
  assert.equal(body.endpoint, undefined);
  await request(port, { path: '/api/state?fresh=1', headers: cookie });
  assert.deepEqual(lists, [{ fresh: false }, { fresh: true }]);
});

/** A monitor that says what it is told to, and remembers being stopped. */
function fakeMonitor(snap) {
  return { stopped: 0, snapshot: () => snap, stop() { this.stopped++; } };
}
const figures = { at: 5000, cpu: 34, mem: { used: 11, total: 32 }, load: 1.2, uptime: 3600, net: { down: 2, up: 0.3 }, disk: { used: 61, total: 100 }, gpus: [] };
const history = { at: [5000], cpu: [34], mem: [34.375], down: [2], up: [0.3], gpus: [] };

test('metrics need the cookie', async (t) => {
  const { port } = await start(t, { monitor: fakeMonitor({}) });
  assert.equal((await request(port, { path: '/api/metrics' })).status, 403);
});

test('metrics: each machine is the monitor\'s snapshot with its id, label and whether it has a VPN', async (t) => {
  const pi = { id: 'pi', label: 'Pi', host: '127.0.0.1', port: 1, username: 'me', keyFile: 'missing', vpn: { script: '/home/lab/vpn.sh' } };
  const snap = {
    box: { up: true, lastSeen: 5000, available: true, latest: figures, history },
    pi: { up: false, lastSeen: null, available: true, latest: null, history: { at: [], cpu: [], mem: [], down: [], up: [], gpus: [] } },
  };
  const { port } = await start(t, { monitor: fakeMonitor(snap), hosts: [pi] });
  const res = await request(port, { path: '/api/metrics', headers: cookie });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(res.body), {
    hosts: [
      { id: 'box', label: 'Box', vpn: false, ...snap.box },
      { id: 'pi', label: 'Pi', vpn: true, ...snap.pi },
    ],
  });
});

test('metrics without a monitor: every machine is down with no figures', async (t) => {
  const { port } = await start(t);
  const body = JSON.parse((await request(port, { path: '/api/metrics', headers: cookie })).body);
  assert.equal(body.hosts.length, 1);
  const [box] = body.hosts;
  assert.equal(box.id, 'box');
  assert.equal(box.label, 'Box');
  assert.equal(box.vpn, false);
  assert.equal(box.up, false);
  assert.equal(box.latest, null);
  assert.equal(box.lastSeen, null);
  assert.equal(box.reason, null);
  assert.equal(box.notice, null);
  assert.deepEqual(box.history.cpu, []);
});

test('state counts a machine the monitor reaches as up, without its own check', async (t) => {
  // The machine's port 1 is closed, so only the monitor can make it up.
  const { port } = await start(t, { monitor: fakeMonitor({ box: { up: true, lastSeen: 5000, available: true, latest: figures, history } }) });
  const state = JSON.parse((await request(port, { path: '/api/state', headers: cookie })).body);
  assert.deepEqual(state.hosts, [{ id: 'box', label: 'Box', up: true }]);
});

test('closing the server stops the monitor and closes the remote connections', async (t) => {
  const monitor = fakeMonitor({});
  const remote = { closed: 0, close() { this.closed++; } };
  const { app } = await start(t, { monitor, remote });
  await new Promise((resolve) => app.server.close(resolve));
  assert.equal(monitor.stopped, 1);
  assert.equal(remote.closed, 1);
});

function socket(port, headers, host = 'box') {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/term?host=${host}`, { headers });
    const notes = [];
    ws.on('unexpected-response', (_req, res) => resolve({ refused: res.statusCode }));
    ws.on('message', (data, isBinary) => !isBinary && notes.push(JSON.parse(data.toString()).note));
    ws.on('close', () => resolve({ notes }));
    ws.on('error', () => {});
  });
}

test('a terminal is refused without the cookie, from another origin, or for an unknown machine', async (t) => {
  const { port, base } = await start(t);
  assert.deepEqual(await socket(port, { Origin: base }), { refused: 403 });
  assert.deepEqual(await socket(port, { ...cookie, Origin: 'https://evil.example' }), { refused: 403 });
  assert.deepEqual(await socket(port, { ...cookie }), { refused: 403 });
  assert.deepEqual(await socket(port, { ...cookie, Origin: base }, 'nope'), { refused: 403 });
});

test('an accepted terminal explains a missing key file and closes', async (t) => {
  const { port, base } = await start(t);
  const result = await socket(port, { ...cookie, Origin: base });
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /key file for Box could not be read/);
});

test('files: listing needs the cookie, a known machine, and reports why it failed', async (t) => {
  const { port } = await start(t);
  assert.equal((await request(port, { path: '/api/files?host=box' })).status, 403);
  assert.equal((await request(port, { path: '/api/files?host=nope', headers: cookie })).status, 404);
  const res = await request(port, { path: '/api/files?host=box&path=/tmp', headers: cookie });
  assert.equal(res.status, 502);
  assert.match(JSON.parse(res.body).error, /key file for Box could not be read/);
});

test('files: downloading and opening the folder need the cookie and this page as origin', async (t) => {
  const { port, calls, base } = await start(t);
  const body = JSON.stringify({ host: 'box', path: '/tmp/report.pdf' });
  for (const path of ['/api/files/download', '/api/files/reveal']) {
    assert.equal((await request(port, { method: 'POST', path, headers: cookie, body })).status, 403, path);
    assert.equal((await request(port, { method: 'POST', path, headers: { ...cookie, Origin: 'https://evil.example' }, body })).status, 403, path);
    assert.equal((await request(port, { method: 'POST', path, headers: { Origin: base }, body })).status, 403, path);
    assert.equal((await request(port, { method: 'POST', path, headers: { ...cookie, Origin: base }, body: '{"host":"nope"}' })).status, 404, path);
    assert.equal((await request(port, { method: 'POST', path, headers: { ...cookie, Origin: base }, body: 'not json' })).status, 400, path);
  }
  assert.deepEqual(calls, []);
  const failed = await request(port, { method: 'POST', path: '/api/files/download', headers: { ...cookie, Origin: base }, body });
  assert.match(JSON.parse(failed.body.trim()).error, /key file for Box could not be read/);
});

test('files: opening the folder ignores any path the page sends', async (t) => {
  const { port, calls, base } = await start(t);
  const body = JSON.stringify({ host: 'box', path: 'C:/Windows', folder: 'C:/Windows' });
  const res = await request(port, { method: 'POST', path: '/api/files/reveal', headers: { ...cookie, Origin: base }, body });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [path.join(os.tmpdir(), 'labc-test-downloads', 'box')]);
});

const pi = { id: 'pi', label: 'Pi', host: '127.0.0.1', port: 1, username: 'me', keyFile: 'missing', vpn: { script: '/home/lab/vpn.sh' } };

/** A VPN runner that answers what it is told to and remembers each call. */
function fakeVpn() {
  const vpn = {
    calls: [],
    info: async (hostId) => (vpn.calls.push(['info', hostId]), { servers: ['ca-van', 'us-chi'], active: 'ca-van', ip: '198.51.100.169' }),
    rotate: async (hostId, name) => (vpn.calls.push(['rotate', hostId, name]), { ok: true, from: '1.1.1.1', to: '2.2.2.2', name: 'us-chi', note: '' }),
  };
  return vpn;
}
const fail = (message, code) => async () => {
  throw Object.assign(new Error(message), { code });
};

test('vpn: the list needs the cookie and a machine with VPN controls', async (t) => {
  const vpn = fakeVpn();
  const { port } = await start(t, { hosts: [pi], vpn });
  assert.equal((await request(port, { path: '/api/vpn?host=pi' })).status, 403);
  for (const path of ['/api/vpn?host=nope', '/api/vpn?host=box', '/api/vpn']) {
    const res = await request(port, { path, headers: cookie });
    assert.equal(res.status, 404, path);
    assert.equal(typeof JSON.parse(res.body).error, 'string', path);
  }
  assert.deepEqual(vpn.calls, []);
  const ok = await request(port, { path: '/api/vpn?host=pi', headers: cookie });
  assert.equal(ok.status, 200);
  assert.match(ok.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(ok.body), { servers: ['ca-van', 'us-chi'], active: 'ca-van', ip: '198.51.100.169' });
  assert.deepEqual(vpn.calls, [['info', 'pi']]);

  vpn.info = fail('The VPN server list on Pi could not be read.');
  const bad = await request(port, { path: '/api/vpn?host=pi', headers: cookie });
  assert.equal(bad.status, 502);
  assert.deepEqual(JSON.parse(bad.body), { error: 'The VPN server list on Pi could not be read.' });
});

test('vpn: without a runner every machine has no VPN controls', async (t) => {
  const { port, base } = await start(t, { hosts: [pi] });
  assert.equal((await request(port, { path: '/api/vpn?host=pi', headers: cookie })).status, 404);
  const body = JSON.stringify({ host: 'pi', name: 'us-chi' });
  assert.equal((await request(port, { method: 'POST', path: '/api/vpn/rotate', headers: { ...cookie, Origin: base }, body })).status, 404);
});

test('vpn: a switch needs the cookie and this page as origin', async (t) => {
  const vpn = fakeVpn();
  const { port, base } = await start(t, { hosts: [pi], vpn });
  const path = '/api/vpn/rotate';
  const body = JSON.stringify({ host: 'pi', name: 'us-chi' });
  assert.equal((await request(port, { method: 'POST', path, headers: cookie, body })).status, 403);
  assert.equal((await request(port, { method: 'POST', path, headers: { ...cookie, Origin: 'https://evil.example' }, body })).status, 403);
  assert.equal((await request(port, { method: 'POST', path, headers: { Origin: base }, body })).status, 403);
  assert.equal((await request(port, { method: 'GET', path, headers: cookie })).status, 404);
  assert.deepEqual(vpn.calls, []);
});

test('vpn: a switch answers with the result, and each refusal has its status', async (t) => {
  const vpn = fakeVpn();
  const { port, base } = await start(t, { hosts: [pi], vpn });
  const post = (body) => request(port, { method: 'POST', path: '/api/vpn/rotate', headers: { ...cookie, Origin: base }, body });

  const ok = await post(JSON.stringify({ host: 'pi', name: 'us-chi' }));
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, from: '1.1.1.1', to: '2.2.2.2', name: 'us-chi', note: '' });
  assert.equal((await post(JSON.stringify({ host: 'pi' }))).status, 200);
  assert.deepEqual(vpn.calls, [['rotate', 'pi', 'us-chi'], ['rotate', 'pi', undefined]]);

  // A failed or unknown outcome is still an answer about the switch, not an error of the request.
  const lost = { ok: false, unknown: true, error: 'The switch did not finish in time. Its outcome is unknown.', status: 'egress IP: 2.2.2.2' };
  vpn.rotate = async () => lost;
  const unknown = await post(JSON.stringify({ host: 'pi' }));
  assert.equal(unknown.status, 200);
  assert.deepEqual(JSON.parse(unknown.body), lost);

  vpn.calls.length = 0;
  vpn.rotate = fail('A switch is already under way.', 'busy');
  const busy = await post(JSON.stringify({ host: 'pi' }));
  assert.equal(busy.status, 409);
  assert.deepEqual(JSON.parse(busy.body), { error: 'A switch is already under way.' });

  vpn.rotate = fail('Pi has no VPN server by that name.', 'bad-name');
  const badName = await post(JSON.stringify({ host: 'pi', name: 'us-zzz' }));
  assert.equal(badName.status, 400);
  assert.deepEqual(JSON.parse(badName.body), { error: 'Pi has no VPN server by that name.' });

  vpn.rotate = fail('Pi could not be reached; the next try is in 5 s.');
  const down = await post(JSON.stringify({ host: 'pi' }));
  assert.equal(down.status, 502);
  assert.deepEqual(JSON.parse(down.body), { error: 'Pi could not be reached; the next try is in 5 s.' });

  // These never reach the runner.
  vpn.rotate = fakeVpn().rotate;
  assert.equal((await post(JSON.stringify({ host: 'box', name: 'us-chi' }))).status, 404);
  assert.equal((await post(JSON.stringify({ host: 'nope' }))).status, 404);
  assert.equal((await post(JSON.stringify({ name: 'us-chi' }))).status, 404);
  assert.equal((await post('not json')).status, 400);
  assert.deepEqual(vpn.calls, []);
});
