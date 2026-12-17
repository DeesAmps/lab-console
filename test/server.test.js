import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../server.js';

// A config whose machine is a closed local port, so nothing real is contacted.
function start(t) {
  return new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => {
        const config = { port, downloads: path.join(os.tmpdir(), 'labc-test-downloads'), hosts: [{ id: 'box', label: 'Box', host: '127.0.0.1', port: 1, username: 'me', keyFile: 'missing' }] };
        const calls = [];
        const endpoint = {
          name: 'model',
          pricePerHour: 2.5,
          status: async () => ({ name: 'model', state: 'running', billing: true, pricePerHour: 2.5 }),
          pause: async () => (calls.push('pause'), { name: 'model', state: 'paused', billing: false, pricePerHour: 2.5 }),
        };
        const app = createApp(config, { secret: 'test-secret', endpoint, reveal: (folder) => calls.push(folder) });
        app.server.listen(port, '127.0.0.1', () => {
          t.after(() => app.server.close());
          resolve({ port, calls, base: `http://127.0.0.1:${port}` });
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
  for (const path of ['/', '/app.js', '/api/state', '/vendor/xterm.js']) {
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
  assert.equal((await request(port, { path: '/vendor/xterm.js', headers: cookie })).status, 200);
  const state = JSON.parse((await request(port, { path: '/api/state', headers: cookie })).body);
  assert.deepEqual(state.hosts, [{ id: 'box', label: 'Box', up: false }]);
  assert.equal(state.endpoint.state, 'running');
});

test('a request for another host name is refused even with the cookie', async (t) => {
  const { port } = await start(t);
  const res = await request(port, { headers: { ...cookie, Host: `evil.example:${port}` } });
  assert.equal(res.status, 403);
});

test('pausing the endpoint needs the cookie and this page as origin', async (t) => {
  const { port, calls, base } = await start(t);
  const path = '/api/endpoint/pause';
  assert.equal((await request(port, { method: 'POST', path, headers: cookie })).status, 403);
  assert.equal((await request(port, { method: 'POST', path, headers: { ...cookie, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request(port, { method: 'POST', path, headers: { Origin: base } })).status, 403);
  assert.deepEqual(calls, []);
  const ok = await request(port, { method: 'POST', path, headers: { ...cookie, Origin: base } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).state, 'paused');
  assert.deepEqual(calls, ['pause']);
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
