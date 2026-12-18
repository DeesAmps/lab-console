import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cookieValue, fromThisPage, hasSession, localHost, newSecret, sameSecret } from '../lib/auth.js';
import { checkConfig, expandHome } from '../lib/config.js';
import { Endpoint, Endpoints } from '../lib/endpoint.js';
import { Files, freeName, inside, localName } from '../lib/files.js';
import { HostKeys, fingerprint } from '../lib/hostkeys.js';
import { Monitor, SAMPLE_COMMAND, figures, parseSample } from '../lib/monitor.js';
import { Remote, defaultConnect } from '../lib/remote.js';
import { Vpn, parseList, parseRotate, rotateCommand } from '../lib/vpn.js';
import { EventEmitter } from 'node:events';

const host = { id: 'box', host: '192.0.2.1', username: 'me', keyFile: '~/.ssh/key' };

test('a secret only matches itself', () => {
  const secret = newSecret();
  assert.equal(sameSecret(secret, secret), true);
  assert.equal(sameSecret(secret + 'x', secret), false);
  assert.equal(sameSecret('', secret), false);
  assert.equal(sameSecret(undefined, secret), false);
  assert.notEqual(newSecret(), newSecret());
});

test('the session cookie is found among others', () => {
  assert.equal(cookieValue('a=1; lab_console=abc; b=2'), 'abc');
  assert.equal(cookieValue('not_lab_console=abc'), null);
  assert.equal(cookieValue(undefined), null);
  assert.equal(hasSession({ headers: { cookie: 'lab_console=s3' } }, 's3'), true);
  assert.equal(hasSession({ headers: { cookie: 'lab_console=nope' } }, 's3'), false);
  assert.equal(hasSession({ headers: {} }, 's3'), false);
});

test('only this page and this machine are accepted', () => {
  assert.equal(fromThisPage({ headers: { origin: 'http://127.0.0.1:7681' } }, 7681), true);
  assert.equal(fromThisPage({ headers: { origin: 'http://localhost:7681' } }, 7681), true);
  assert.equal(fromThisPage({ headers: { origin: 'http://127.0.0.1:9999' } }, 7681), false);
  assert.equal(fromThisPage({ headers: { origin: 'https://evil.example' } }, 7681), false);
  assert.equal(fromThisPage({ headers: {} }, 7681), false);
  assert.equal(localHost({ headers: { host: '127.0.0.1:7681' } }, 7681), true);
  assert.equal(localHost({ headers: { host: 'evil.example:7681' } }, 7681), false);
});

test('config: defaults are filled in and ~ is expanded', () => {
  const config = checkConfig({ hosts: [host] });
  assert.equal(config.port, 7681);
  assert.equal(config.hosts[0].port, 22);
  assert.equal(config.hosts[0].label, 'box');
  assert.equal(config.hosts[0].keyFile, path.join(os.homedir(), '.ssh/key'));
  assert.deepEqual(config.endpoints, []);
  assert.equal(expandHome('C:/keys/k'), 'C:/keys/k');
});

test('config: mistakes are named', () => {
  assert.throws(() => checkConfig({ hosts: [] }), /at least one machine/);
  assert.throws(() => checkConfig({ hosts: [{ ...host, id: 'Bad Id' }] }), /hosts\[0\]\.id/);
  assert.throws(() => checkConfig({ hosts: [host, host] }), /used twice/);
  assert.throws(() => checkConfig({ hosts: [{ ...host, keyFile: '' }] }), /keyFile is required/);
  assert.throws(() => checkConfig({ port: 0, hosts: [host] }), /port must be/);
  assert.throws(() => checkConfig({ hosts: [host], endpoint: { name: 'x' } }), /endpoints\[0\]\.namespace/);
});

test('config: several endpoints, and the old single key still loads', () => {
  const base = { hosts: [{ id: 'a', host: 'h', username: 'u', keyFile: 'k' }] };
  const e = { namespace: 'me', name: 'm1', tokenFile: '~/t', pricePerHour: 2.5 };
  assert.deepEqual(checkConfig(base).endpoints, []);
  assert.equal(checkConfig(base).discoverEndpoints, true);
  const old = checkConfig({ ...base, endpoint: e });
  assert.equal(old.endpoints.length, 1);
  assert.equal(old.endpoints[0].label, 'm1');
  assert.equal(old.endpoint, undefined);
  const many = checkConfig({ ...base, endpoints: [e, { ...e, name: 'm2', label: 'Big', pricePerHour: undefined }], discoverEndpoints: false });
  assert.deepEqual(many.endpoints.map((x) => [x.name, x.label, x.pricePerHour]), [['m1', 'm1', 2.5], ['m2', 'Big', null]]);
  assert.equal(many.discoverEndpoints, false);
  assert.throws(() => checkConfig({ ...base, endpoint: e, endpoints: [e] }), /endpoint.*endpoints|both/i);
  assert.throws(() => checkConfig({ ...base, endpoints: [e, e] }), /twice/);
  // A name is unique across namespaces too: the page acts on endpoints by name alone.
  assert.throws(() => checkConfig({ ...base, endpoints: [e, { ...e, namespace: 'team' }] }), /endpoints\[1\].*"m1".*twice/);
  // A configured name must be one the page's buttons can send.
  for (const name of ['a/b', '-x', '.x', 'has space', 'x'.repeat(65), 'ü']) {
    assert.throws(() => checkConfig({ ...base, endpoints: [{ ...e, name }] }), /endpoints\[0\]\.name/, name);
  }
  assert.equal(checkConfig({ ...base, endpoints: [{ ...e, name: `A9._-${'x'.repeat(59)}` }] }).endpoints[0].name.length, 64);
  assert.throws(() => checkConfig({ ...base, endpoints: [{ ...e, name: '' }] }), /endpoints\[0\]\.name/);
  assert.throws(() => checkConfig({ ...base, endpoints: {} }), /endpoints/);
});

test('config: vpn is off unless a safe absolute script path is given', () => {
  const vhost = { id: 'a', host: 'h', username: 'u', keyFile: 'k' };
  assert.equal(checkConfig({ hosts: [vhost] }).hosts[0].vpn, null);
  assert.deepEqual(checkConfig({ hosts: [{ ...vhost, vpn: { script: '/home/lab/vpn/vpn.sh' } }] }).hosts[0].vpn, { script: '/home/lab/vpn/vpn.sh' });
  for (const script of ['vpn.sh', '~/vpn.sh', '/a b/vpn.sh', '/a/vpn.sh; rm -rf /', '/a/$(x)', '/a/../b', '', 7]) {
    assert.throws(() => checkConfig({ hosts: [{ ...vhost, vpn: { script } }] }), /vpn\.script/, String(script));
  }
});

test('host keys: first seen is remembered, a different key is refused', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'labc-')), 'known.json');
  const keys = new HostKeys(file);
  assert.equal(keys.check('box', Buffer.from('key-one')), 'new');
  assert.equal(keys.check('box', Buffer.from('key-one')), 'known');
  assert.equal(keys.check('box', Buffer.from('key-two')), 'changed');
  assert.equal(new HostKeys(file).check('box', Buffer.from('key-one')), 'known');
  assert.match(fingerprint(Buffer.from('key-one')), /^SHA256:[A-Za-z0-9+/]+$/);
});

test('endpoint: the token goes to Hugging Face and never into the summary', async () => {
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'labc-')), 'token');
  fs.writeFileSync(tokenFile, 'hf_test_token\n');
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, method: options.method, auth: options.headers.Authorization });
    return { ok: true, json: async () => ({ status: { state: 'running', message: 'Endpoint is ready' } }) };
  };
  const endpoint = new Endpoint({ namespace: 'me', name: 'model', tokenFile, pricePerHour: 2.5 }, fakeFetch);
  const status = await endpoint.status();
  await endpoint.pause();
  assert.deepEqual(status, { name: 'model', label: 'model', state: 'running', message: 'Endpoint is ready', billing: true, pricePerHour: 2.5 });
  assert.equal(new Endpoint({ namespace: 'me', name: 'model', tokenFile, label: 'Big' }).summarise({}).label, 'Big');
  assert.equal(JSON.stringify(status).includes('hf_test_token'), false);
  assert.equal(calls[0].auth, 'Bearer hf_test_token');
  assert.equal(calls[0].url, 'https://api.endpoints.huggingface.cloud/v2/endpoint/me/model');
  assert.deepEqual([calls[1].method, calls[1].url.endsWith('/pause')], ['POST', true]);
  assert.equal(endpoint.summarise({ status: { state: 'paused' } }).billing, false);
});

test('endpoint: a failure is reported without the token', async () => {
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'labc-')), 'token');
  fs.writeFileSync(tokenFile, 'hf_test_token');
  const endpoint = new Endpoint({ namespace: 'me', name: 'model', tokenFile }, async () => ({ ok: false, status: 403 }));
  await assert.rejects(endpoint.status(), (e) => /403/.test(e.message) && !e.message.includes('hf_test_token'));
});

const HF = 'https://api.endpoints.huggingface.cloud/v2/endpoint';

function tokenFileWith(text = 'hf_test_token\n') {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'labc-')), 'token');
  fs.writeFileSync(file, text);
  return file;
}

/** A fake Hugging Face: answers from a table of "METHOD url" -> body (or a status number), and records every call. */
function fakeHf(routes) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, auth: options.headers.Authorization });
    const answer = routes[`${options.method} ${url}`];
    if (answer === undefined) return { ok: false, status: 404, json: async () => ({}) };
    if (typeof answer === 'number') return { ok: false, status: answer, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => answer };
  };
  return { calls, fetchImpl };
}

const item = (name, state) => ({ name, status: { state, message: `${name} is ${state}` } });
const configured = (tokenFile, name, extra = {}) => ({ namespace: 'me', name, tokenFile, pricePerHour: 1.5, label: name, ...extra });

test('endpoints: configured first, discovered after, one list call per namespace', async () => {
  const tokenFile = tokenFileWith();
  const hf = fakeHf({ [`GET ${HF}/me`]: { items: [item('m1', 'running'), item('m2', 'paused'), item('zeta', 'paused'), item('alpha', 'running')] } });
  let clock = 1000;
  const config = { endpoints: [configured(tokenFile, 'm2', { label: 'Second' }), configured(tokenFile, 'm1')], discoverEndpoints: true };
  const eps = new Endpoints(config, hf.fetchImpl, () => clock);
  const rows = await eps.all();
  assert.deepEqual(rows.map((r) => r.name), ['m2', 'm1', 'alpha', 'zeta']);
  assert.deepEqual(rows.map((r) => r.discovered), [false, false, true, true]);
  assert.deepEqual(rows.map((r) => r.state), ['paused', 'running', 'running', 'paused']);
  assert.deepEqual(rows.map((r) => r.actionable), [true, true, true, true]);
  assert.deepEqual(rows.map((r) => r.stale), [false, false, false, false]);
  assert.deepEqual(rows[0], { name: 'm2', label: 'Second', namespace: 'me', state: 'paused', message: 'm2 is paused', billing: false, pricePerHour: 1.5, discovered: false, stale: false, since: 1000, actionable: true });
  const alpha = rows[2];
  assert.equal(alpha.pricePerHour, null);
  assert.equal(alpha.billing, true);
  assert.equal(alpha.label, 'alpha');
  assert.equal(alpha.namespace, 'me');
  assert.deepEqual(hf.calls, [{ url: `${HF}/me`, method: 'GET', auth: 'Bearer hf_test_token' }]);
  clock += 59000;
  await eps.all();
  assert.equal(hf.calls.length, 1);
  await eps.all({ fresh: true });
  assert.equal(hf.calls.length, 2);
});

test('endpoints: a bare list is accepted too', async () => {
  const tokenFile = tokenFileWith();
  const hf = fakeHf({ [`GET ${HF}/me`]: [item('m1', 'running')] });
  const rows = await new Endpoints({ endpoints: [configured(tokenFile, 'm1')], discoverEndpoints: true }, hf.fetchImpl).all();
  assert.deepEqual(rows.map((r) => [r.name, r.state]), [['m1', 'running']]);
});

test('endpoints: one that the account no longer has is offline, "not found"', async () => {
  const tokenFile = tokenFileWith();
  const hf = fakeHf({ [`GET ${HF}/me`]: { items: [item('m2', 'paused')] } });
  const rows = await new Endpoints({ endpoints: [configured(tokenFile, 'm1'), configured(tokenFile, 'm2')], discoverEndpoints: true }, hf.fetchImpl).all();
  assert.deepEqual(rows.map((r) => [r.name, r.state, r.message, r.billing]), [
    ['m1', 'offline', 'not found in this account', false],
    ['m2', 'paused', 'm2 is paused', false],
  ]);
  assert.equal(hf.calls.length, 1);
});

test('endpoints: a failed list call falls back to single status calls and keeps discovered rows as stale', async () => {
  const tokenFile = tokenFileWith();
  const routes = { [`GET ${HF}/me`]: { items: [item('m1', 'paused'), item('zeta', 'running')] } };
  const hf = fakeHf(routes);
  let clock = 1000;
  const eps = new Endpoints({ endpoints: [configured(tokenFile, 'm1')], discoverEndpoints: true }, hf.fetchImpl, () => clock);
  await eps.all();
  routes[`GET ${HF}/me`] = 500;
  routes[`GET ${HF}/me/m1`] = item('m1', 'initializing');
  clock += 61000;
  const rows = await eps.all();
  assert.deepEqual(hf.calls.map((c) => c.url), [`${HF}/me`, `${HF}/me`, `${HF}/me/m1`]);
  assert.deepEqual(rows.map((r) => [r.name, r.state, r.discovered, r.stale, r.actionable]), [
    ['m1', 'initializing', false, false, true],
    ['zeta', 'running', true, true, true],
  ]);
  assert.equal(rows[1].since, 1000);

  // With discovery off there is no list call at all, only the single status calls.
  const off = fakeHf({ [`GET ${HF}/me/m1`]: item('m1', 'running') });
  const only = await new Endpoints({ endpoints: [configured(tokenFile, 'm1')], discoverEndpoints: false }, off.fetchImpl).all();
  assert.deepEqual(only.map((r) => [r.name, r.state, r.discovered]), [['m1', 'running', false]]);
  assert.deepEqual(off.calls.map((c) => c.url), [`${HF}/me/m1`]);
});

test('endpoints: a failure never carries the token', async () => {
  const tokenFile = tokenFileWith();
  const hf = fakeHf({ [`GET ${HF}/me`]: 401, [`GET ${HF}/me/m1`]: 401, [`GET ${HF}/me/m2`]: 401 });
  const rows = await new Endpoints({ endpoints: [configured(tokenFile, 'm1'), configured(tokenFile, 'm2')], discoverEndpoints: true }, hf.fetchImpl).all();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.state, 'offline');
    assert.equal(row.message, 'Hugging Face answered 401');
    assert.equal(row.billing, false);
  }
  assert.equal(JSON.stringify(rows).includes('hf_test_token'), false);
});

test('endpoints: a token file that cannot be read makes the row offline, in plain words, without its path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labc-'));
  const tokenFile = path.join(dir, 'no-such-token');
  let asked = 0;
  const fetchImpl = async () => (asked++, { ok: true, json: async () => ({}) });
  const [row] = await new Endpoints({ endpoints: [configured(tokenFile, 'big')] }, fetchImpl).all();
  assert.equal(row.state, 'offline');
  assert.equal(row.message, 'The Hugging Face token file could not be read.');
  assert.equal(row.billing, false);
  assert.equal(JSON.stringify(row).includes(dir), false);
  assert.equal(JSON.stringify(row).includes('ENOENT'), false);
  assert.equal(asked, 0); // nothing is sent without a token
  await assert.rejects(new Endpoint(configured(tokenFile, 'big'), fetchImpl).status(), /^Error: The Hugging Face token file could not be read\.$/);
});

test('endpoints: since moves only when the state changes', async () => {
  const tokenFile = tokenFileWith();
  const routes = { [`GET ${HF}/me`]: { items: [item('m1', 'initializing')] } };
  let clock = 1000;
  const eps = new Endpoints({ endpoints: [configured(tokenFile, 'm1')], discoverEndpoints: true }, fakeHf(routes).fetchImpl, () => clock);
  assert.equal((await eps.all())[0].since, 1000);
  clock = 62000;
  assert.equal((await eps.all({ fresh: true }))[0].since, 1000);
  routes[`GET ${HF}/me`] = { items: [item('m1', 'running')] };
  clock = 123000;
  const [row] = await eps.all({ fresh: true });
  assert.deepEqual([row.state, row.since], ['running', 123000]);
});

test('endpoints: a namespace with a moving endpoint is asked again after 5 s, a quiet one after 60 s', async () => {
  const meToken = tokenFileWith();
  const teamToken = tokenFileWith('hf_team_token');
  const hf = fakeHf({
    [`GET ${HF}/me`]: { items: [item('m1', 'initializing')] },
    [`GET ${HF}/team`]: { items: [item('x', 'paused')] },
  });
  let clock = 0;
  const config = { endpoints: [configured(meToken, 'm1'), configured(teamToken, 'x', { namespace: 'team' })], discoverEndpoints: true };
  const eps = new Endpoints(config, hf.fetchImpl, () => clock);
  const count = (ns) => hf.calls.filter((c) => c.url === `${HF}/${ns}`).length;
  await eps.all();
  clock = 4999;
  await eps.all();
  assert.deepEqual([count('me'), count('team')], [1, 1]);
  clock = 5000;
  await eps.all();
  assert.deepEqual([count('me'), count('team')], [2, 1]);
  clock = 59999;
  await eps.all();
  assert.deepEqual([count('me'), count('team')], [3, 1]);
  clock = 60000;
  await eps.all();
  assert.deepEqual([count('me'), count('team')], [3, 2]);
});

test('endpoints: with none configured nothing is asked and nothing is listed', async () => {
  const hf = fakeHf({});
  assert.deepEqual(await new Endpoints({ endpoints: [], discoverEndpoints: true }, hf.fetchImpl).all(), []);
  assert.deepEqual(hf.calls, []);
});

test('endpoints: a name in two namespaces can only be acted on where it is configured', async () => {
  const meToken = tokenFileWith();
  const teamToken = tokenFileWith('hf_team_token');
  const hf = fakeHf({
    [`GET ${HF}/me`]: { items: [item('m1', 'paused')] },
    [`GET ${HF}/team`]: { items: [item('m1', 'running'), item('x', 'paused')] },
    [`POST ${HF}/me/m1/resume`]: item('m1', 'pending'),
  });
  const config = { endpoints: [configured(meToken, 'm1'), configured(teamToken, 'x', { namespace: 'team' })], discoverEndpoints: true };
  const eps = new Endpoints(config, hf.fetchImpl);
  const rows = await eps.all();
  assert.deepEqual(rows.map((r) => [r.namespace, r.name, r.discovered, r.actionable]), [
    ['me', 'm1', false, true],
    ['team', 'x', false, true],
    ['team', 'm1', true, false],
  ]);
  assert.deepEqual(hf.calls.map((c) => [c.url, c.auth]), [[`${HF}/me`, 'Bearer hf_test_token'], [`${HF}/team`, 'Bearer hf_team_token']]);
  const row = await eps.act('m1', 'resume');
  assert.deepEqual([row.namespace, row.state, row.billing], ['me', 'pending', true]);
  assert.equal(hf.calls[2].url, `${HF}/me/m1/resume`);
});

test('endpoints: act refuses a name it does not know', async () => {
  const tokenFile = tokenFileWith();
  const hf = fakeHf({ [`GET ${HF}/me`]: { items: [item('m1', 'paused')] } });
  const eps = new Endpoints({ endpoints: [configured(tokenFile, 'm1')], discoverEndpoints: true }, hf.fetchImpl);
  await assert.rejects(eps.act('nope', 'resume'), (e) => e.code === 'unknown');
  await assert.rejects(eps.act('a/b', 'resume'), (e) => e.code === 'unknown');
  await assert.rejects(eps.act('m1', 'delete'), (e) => e.code === 'unknown');
  assert.equal(hf.calls.some((c) => c.method === 'POST'), false);
});

test('endpoints: act on a discovered name posts to that endpoint and returns its row', async () => {
  const tokenFile = tokenFileWith();
  const hf = fakeHf({
    [`GET ${HF}/me`]: { items: [item('m1', 'paused'), item('zeta', 'paused')] },
    [`POST ${HF}/me/zeta/resume`]: item('zeta', 'initializing'),
  });
  const eps = new Endpoints({ endpoints: [configured(tokenFile, 'm1')], discoverEndpoints: true }, hf.fetchImpl, () => 5000);
  await eps.all();
  const row = await eps.act('zeta', 'resume');
  assert.deepEqual(row, { name: 'zeta', label: 'zeta', namespace: 'me', state: 'initializing', message: 'zeta is initializing', billing: true, pricePerHour: null, discovered: true, stale: false, since: 5000, actionable: true });
  assert.deepEqual(hf.calls[1], { url: `${HF}/me/zeta/resume`, method: 'POST', auth: 'Bearer hf_test_token' });
});

test('config: downloads has a default and can be set', () => {
  assert.equal(checkConfig({ hosts: [host] }).downloads, path.join(os.homedir(), 'Downloads', 'lab-console'));
  assert.equal(checkConfig({ hosts: [host], downloads: '~/reports' }).downloads, path.join(os.homedir(), 'reports'));
  assert.throws(() => checkConfig({ hosts: [host], downloads: 5 }), /downloads must be/);
});

test('files: a remote name cannot choose where its copy is written', () => {
  assert.equal(localName('report.pdf'), 'report.pdf');
  assert.equal(localName('../../etc/passwd'), 'passwd');
  assert.equal(localName('a\\b\\evil.exe'), 'evil.exe');
  assert.equal(localName('C:x?*.txt'), 'C_x__.txt');
  assert.equal(localName('..'), 'file');
  assert.equal(localName(''), 'file');
  assert.equal(localName('notes. . '), 'notes');
  assert.equal(localName('CON'), '_CON');
  assert.equal(localName('nul.txt'), '_nul.txt');
  assert.equal(localName('console.log'), 'console.log');
  assert.equal(localName('tab\there'), 'tab_here');
  assert.equal(inside('/d/box', '/d/box/a.txt'), true);
  assert.equal(inside('/d/box', '/d/box/../a.txt'), false);
  assert.equal(inside('/d/box', '/d/box'), false);
  for (const bad of ['../x', '..\\x', '/abs/x', 'C:\\x', '..']) {
    assert.equal(inside('/d/box', path.join('/d/box', localName(bad))), true, bad);
  }
});

test('files: a name already taken is never reused', () => {
  const taken = (...names) => (f) => names.includes(path.basename(f));
  assert.equal(freeName('/d', 'r.pdf', taken()), 'r.pdf');
  assert.equal(freeName('/d', 'r.pdf', taken('r.pdf')), 'r (1).pdf');
  assert.equal(freeName('/d', 'r.pdf', taken('r.pdf', 'r (1).pdf')), 'r (2).pdf');
  assert.equal(freeName('/d', 'r.pdf', taken('r.pdf.part')), 'r (1).pdf');
  assert.equal(freeName('/d', 'README', taken('README')), 'README (1)');
  assert.equal(freeName('/d', 'a.tar.gz', taken('a.tar.gz')), 'a.tar (1).gz');
});

test('files: each machine has its own folder, and failures are explained', async () => {
  const config = checkConfig({ hosts: [{ ...host, keyFile: path.join(os.tmpdir(), 'labc-no-such-key') }], downloads: path.join(os.tmpdir(), 'labc-dl') });
  const files = new Files(config, null);
  assert.equal(files.folder('box'), path.join(os.tmpdir(), 'labc-dl', 'box'));
  await assert.rejects(files.list('box', ''), /key file for box could not be read/);
  await assert.rejects(files.list('nope', ''), /No such machine/);
  await assert.rejects(files.download('box', ''), /No file was named/);
  assert.equal(files.links.size, 0);
});

// What SAMPLE_COMMAND prints on an Ubuntu machine, in the real formats, with round numbers.
const AVAILABLE_BYTES = 25165824 * 1024;
const ETH0_RX = 9876543210;
const ETH0_TX = 1234567890;
const WG0_RX = 55555555;
const WG0_TX = 66666666;
const COMMON = [
  '@@stat',
  'cpu  1000 50 400 8000 100 20 30 0 0 0',
  '@@mem',
  'MemTotal:       33554432 kB',
  'MemFree:         1048576 kB',
  'MemAvailable:   25165824 kB',
  'Buffers:          524288 kB',
  'Cached:         20971520 kB',
  'SwapTotal:       2097152 kB',
  '@@load',
  '1.25 0.80 0.50 2/512 12345',
  '@@uptime',
  '86400.52 1234567.89',
  '@@net',
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo:  123456     789    0    0    0     0          0         0   123456     789    0    0    0     0       0          0',
  `  eth0:${ETH0_RX} 1234567 0 0 0 0 0 1234 ${ETH0_TX} 987654 0 0 0 0 0 0`,
  `   wg0: ${WG0_RX} 44444 0 0 0 0 0 0 ${WG0_TX} 33333 0 0 0 0 0 0`,
  '@@df',
  'Filesystem         1-blocks         Used    Available Capacity Mounted on',
  '/dev/nvme0n1p2 1006450962432 412316860416 543003070464      44% /',
  '@@gpu',
];
const WITH_GPU = [...COMMON, 'NVIDIA GeForce RTX 3090, 78, 19000, 24576, 71', ''].join('\n');
const WITHOUT_GPU = [...COMMON, ''].join('\n');

test('monitor: the sample command is one fixed sh -c line', () => {
  assert.match(SAMPLE_COMMAND, /^sh -c '[^']+'$/);
  for (const marker of ['@@stat', '@@mem', '@@load', '@@uptime', '@@net', '@@df', '@@gpu']) assert.ok(SAMPLE_COMMAND.includes(`echo ${marker};`), marker);
  assert.ok(SAMPLE_COMMAND.includes('; timeout 3 nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null'));
  assert.ok(SAMPLE_COMMAND.includes('df -P -B1 /'));
});

test('monitor: a sample is parsed', () => {
  const raw = parseSample(WITH_GPU);
  assert.equal(raw.mem.total, 32 * 2 ** 30);
  assert.equal(raw.mem.used, raw.mem.total - AVAILABLE_BYTES);
  assert.deepEqual(raw.cpu, { busy: 1500, total: 9600 }); // idle and iowait are not busy
  assert.equal(raw.load, 1.25);
  assert.equal(raw.uptime, 86400.52);
  assert.deepEqual(raw.disk, { used: 412316860416, total: 1006450962432 });
  assert.equal(raw.gpus.length, 1);
  assert.deepEqual(raw.gpus[0], { name: 'NVIDIA GeForce RTX 3090', util: 78, memUsed: 19000 * 2 ** 20, memTotal: 24576 * 2 ** 20, temp: 71 });
  assert.equal(raw.gpus[0].memTotal, 24576 * 2 ** 20);
  assert.equal(raw.gpus[0].temp, 71);
  assert.equal(raw.net.rx, ETH0_RX + WG0_RX); // lo is left out
  assert.equal(raw.net.tx, ETH0_TX + WG0_TX);
  assert.deepEqual(parseSample(WITHOUT_GPU).gpus, []);
});

test('monitor: a GPU field that says [N/A] is null, and the GPU is kept', () => {
  const raw = parseSample([...COMMON, 'NVIDIA GeForce RTX 3090, 78, 19000, 24576, [N/A]', 'Tesla T4, [N/A], 100, 15360, 40', ''].join('\n'));
  assert.equal(raw.gpus.length, 2);
  assert.equal(raw.gpus[0].temp, null);
  assert.equal(raw.gpus[0].util, 78);
  assert.deepEqual(raw.gpus[1], { name: 'Tesla T4', util: null, memUsed: 100 * 2 ** 20, memTotal: 15360 * 2 ** 20, temp: 40 });
});

test('monitor: a cut-off or garbage answer is not a sample', () => {
  for (const text of ['', 'bash: cat: command not found', WITH_GPU.slice(0, 40), '@@stat\ncpu x y z\n@@mem\n']) assert.equal(parseSample(text), null, text);
  assert.equal(parseSample(WITHOUT_GPU.replace('MemAvailable:   25165824 kB\n', '')), null);
  assert.equal(parseSample(WITHOUT_GPU.replace(/@@df\n[^@]*/, '@@df\n')).disk, null);
});

test('monitor: rates come from two samples, and never go negative', () => {
  const base = parseSample(WITH_GPU);
  const prev = { ...base, cpu: { busy: 100, total: 1000 }, net: { rx: 5_000_000, tx: 1_000_000 } };
  const now = { ...base, cpu: { busy: 150, total: 1200 }, net: { rx: 7_000_000, tx: 1_500_000 } };
  const f = figures(prev, 10_000, now, 12_000);
  assert.equal(f.at, 12_000);
  assert.equal(f.cpu, 25);
  assert.deepEqual(f.net, { down: 1_000_000, up: 250_000 });
  assert.deepEqual(f.mem, base.mem);
  assert.equal(f.load, 1.25);
  assert.equal(f.uptime, 86400.52);
  assert.deepEqual(f.disk, base.disk);
  assert.deepEqual(f.gpus, base.gpus);

  const first = figures(null, null, now, 12_000);
  assert.equal(first.cpu, null);
  assert.deepEqual(first.net, { down: null, up: null });

  // After a reboot the counters start again from zero: no figure rather than a negative one.
  const lower = figures(now, 12_000, prev, 14_000);
  assert.equal(lower.cpu, null);
  assert.deepEqual(lower.net, { down: null, up: null });
});

/** A remote whose answer is set by the test; it records every command and can be held until released. */
function fakeRemote() {
  const remote = {
    calls: 0,
    answer: async () => ({ code: 0, stdout: WITH_GPU, ended: true }),
    connected: () => true,
    exec: async (hostId, command, options) => {
      remote.calls++;
      assert.equal(command, SAMPLE_COMMAND);
      assert.equal(options.timeoutMs, 4000);
      remote.onEnd = options.onEnd;
      return remote.answer(hostId);
    },
  };
  return remote;
}

test('monitor: history is capped and an unreachable machine is marked down', async () => {
  const remote = fakeRemote();
  let clock = 0;
  const monitor = new Monitor({ hosts: [{ id: 'box', label: 'Box' }] }, remote, { keep: 120, now: () => clock });
  assert.deepEqual(monitor.snapshot().box, { up: false, reason: null, notice: null, lastSeen: null, available: true, latest: null, history: { at: [], cpu: [], mem: [], down: [], up: [], gpus: [] } });
  for (let i = 0; i < 125; i++) {
    clock += 5000;
    await monitor.tick();
  }
  let box = monitor.snapshot().box;
  assert.equal(box.history.at.length, 120);
  assert.equal(box.history.at[119], 125 * 5000);
  assert.equal(box.history.at[0], 6 * 5000);
  for (const key of ['cpu', 'mem', 'down', 'up']) assert.equal(box.history[key].length, 120, key);
  assert.equal(box.history.gpus.length, 1);
  assert.equal(box.history.gpus[0].length, 120);
  assert.equal(box.history.gpus[0][119], 78);
  assert.equal(box.history.mem[119], 25); // 8 GiB of 32 GiB used
  assert.equal(box.up, true);
  assert.equal(box.available, true);
  assert.equal(box.lastSeen, 125 * 5000);
  const latest = box.latest;
  assert.equal(latest.at, 125 * 5000);
  assert.equal(latest.cpu, null); // the same counters twice: nothing moved
  assert.deepEqual(latest.net, { down: 0, up: 0 });

  remote.answer = async () => { throw new Error('Box could not be reached.'); };
  clock += 5000;
  await monitor.tick();
  box = monitor.snapshot().box;
  assert.equal(box.up, false);
  assert.equal(box.lastSeen, 125 * 5000);
  assert.deepEqual(box.latest, latest);
  assert.equal(box.history.at.length, 120);

  remote.answer = async () => ({ code: 0, stdout: 'garbage', ended: true });
  clock += 5000;
  await monitor.tick();
  box = monitor.snapshot().box;
  assert.equal(box.available, false);
  assert.equal(box.up, true);
  assert.equal(box.lastSeen, clock);
  assert.deepEqual(box.latest, latest);
});

test('monitor: a late answer is skipped, and a machine still answering is not asked again', async () => {
  const remote = fakeRemote();
  let release;
  remote.answer = () => new Promise((resolve) => (release = resolve));
  const monitor = new Monitor({ hosts: [{ id: 'box', label: 'Box' }] }, remote, { now: () => 1000 });
  const first = monitor.tick();
  await monitor.tick();
  assert.equal(remote.calls, 1);
  release({ code: null, stdout: WITH_GPU.slice(0, 100), ended: false });
  await first;
  const box = monitor.snapshot().box;
  assert.equal(box.latest, null);
  assert.equal(box.history.at.length, 0);
  assert.equal(box.up, true); // the connection is still there
  remote.onEnd(); // the late command has finished on the machine
  remote.answer = async () => ({ code: 0, stdout: WITH_GPU, ended: true });
  await monitor.tick();
  assert.equal(remote.calls, 2);
  assert.equal(monitor.snapshot().box.history.at.length, 1);
});

test('monitor: a late sample still running on the machine holds back the next ones until it ends', async () => {
  const remote = fakeRemote();
  const monitor = new Monitor({ hosts: [{ id: 'box', label: 'Box' }, { id: 'other', label: 'Other' }] }, remote, { now: () => 1000 });
  const asked = [];
  const exec = remote.exec;
  remote.exec = (hostId, ...rest) => {
    asked.push(hostId);
    return exec(hostId, ...rest);
  };
  const onEnds = {};
  remote.answer = async (hostId) => {
    onEnds[hostId] = remote.onEnd;
    return hostId === 'box' ? { code: null, stdout: '', ended: false } : { code: 0, stdout: WITH_GPU, ended: true };
  };
  await monitor.tick();
  await monitor.tick();
  await monitor.tick();
  assert.deepEqual(asked, ['box', 'other', 'other', 'other']);
  onEnds.box(); // it finally ends on the machine
  await monitor.tick();
  assert.deepEqual(asked.filter((h) => h === 'box').length, 2);

  // If the connection is gone, the stuck command cannot be waited for: sampling goes on.
  await monitor.tick();
  assert.equal(asked.filter((h) => h === 'box').length, 2);
  remote.connected = () => false;
  await monitor.tick();
  assert.equal(asked.filter((h) => h === 'box').length, 3);
});

test('monitor: a machine whose samples stop arriving is down after 3 misses, until one arrives', async () => {
  const remote = fakeRemote();
  let clock = 1000;
  const monitor = new Monitor({ hosts: [{ id: 'box', label: 'Box' }] }, remote, { now: () => clock });
  await monitor.tick();
  const { lastSeen, latest } = monitor.snapshot().box;
  assert.equal(lastSeen, 1000);

  // Late, then skipped twice while that late one still runs: three samples that did not arrive.
  remote.answer = async () => ({ code: null, stdout: '', ended: false });
  const ups = [];
  for (let i = 0; i < 3; i++) {
    clock += 5000;
    await monitor.tick();
    ups.push(monitor.snapshot().box.up);
  }
  assert.deepEqual(ups, [true, true, false]);
  assert.equal(remote.calls, 2);
  assert.equal(monitor.snapshot().box.lastSeen, lastSeen);
  assert.deepEqual(monitor.snapshot().box.latest, latest);

  // Three late answers in a row (each ended on the machine before the next tick) count the same.
  remote.onEnd();
  remote.answer = async () => ({ code: 0, stdout: WITH_GPU, ended: true });
  await monitor.tick();
  assert.equal(monitor.snapshot().box.up, true);
  remote.answer = async () => {
    const onEnd = remote.onEnd;
    setImmediate(onEnd);
    return { code: null, stdout: '', ended: false };
  };
  const again = [];
  for (let i = 0; i < 3; i++) {
    await monitor.tick();
    await new Promise((resolve) => setImmediate(resolve));
    again.push(monitor.snapshot().box.up);
  }
  assert.deepEqual(again, [true, true, false]);
  assert.equal(remote.calls, 6);
});

test('monitor: start samples at once and on every interval, stop ends it', async () => {
  const remote = fakeRemote();
  const monitor = new Monitor({ hosts: [{ id: 'box', label: 'Box' }] }, remote, { intervalMs: 10 });
  monitor.start();
  await new Promise((resolve) => setTimeout(resolve, 45));
  monitor.stop();
  const calls = remote.calls;
  assert.ok(calls >= 3, `sampled ${calls} times`);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(remote.calls, calls);
});

/** A fake ssh2 client: exec hands the test each stream, and end() closes it like the real one. */
function fakeClient() {
  const client = new EventEmitter();
  client.streams = [];
  client.ended = false;
  client.exec = (command, cb) => {
    const stream = new EventEmitter();
    stream.command = command;
    stream.stderr = new EventEmitter();
    stream.stderr.resume = () => {};
    stream.signalled = false;
    stream.closedByUs = false;
    stream.signal = () => (stream.signalled = true);
    stream.close = () => (stream.closedByUs = true);
    client.streams.push(stream);
    cb(null, stream);
    client.emit('stream', stream);
  };
  client.end = () => {
    if (client.ended) return;
    client.ended = true;
    client.emit('close');
  };
  return client;
}

const remoteConfig = { hosts: [{ id: 'box', label: 'Box' }] };
const answers = (client, reply) => client.on('stream', (stream) => setImmediate(() => reply(stream)));
const finishes = (stdout, code = 0) => (stream) => {
  stream.emit('data', Buffer.from(stdout));
  stream.emit('exit', code);
  stream.emit('close');
};

test('remote: one connection is reused, a timeout resolves without killing, backoff holds', async () => {
  const clients = [];
  const remote = new Remote(remoteConfig, 'the host keys', async (host, hostKeys) => {
    assert.equal(host.id, 'box');
    assert.equal(hostKeys, 'the host keys');
    const client = fakeClient();
    answers(client, (stream) => finishes(`said ${stream.command}`, stream.command === 'echo one' ? 0 : 3)(stream));
    clients.push(client);
    return client;
  });
  assert.equal(remote.connected('box'), false);
  // Two at once while the connection is still being made, then one more on the open connection.
  const [one, two] = await Promise.all([remote.exec('box', 'echo one', { timeoutMs: 1000 }), remote.exec('box', 'echo two', { timeoutMs: 1000 })]);
  assert.deepEqual(one, { code: 0, stdout: 'said echo one', ended: true });
  assert.deepEqual(two, { code: 3, stdout: 'said echo two', ended: true });
  assert.deepEqual(await remote.exec('box', 'echo one', { timeoutMs: 1000 }), one);
  assert.equal(clients.length, 1);
  assert.equal(remote.connected('box'), true);

  // A command that does not finish in time: what arrived so far, and the command is left alone.
  const client = clients[0];
  client.removeAllListeners('stream');
  let ends = 0;
  answers(client, (stream) => stream.emit('data', Buffer.from('partial')));
  const late = await remote.exec('box', 'sleep 100', { timeoutMs: 20, onEnd: () => ends++ });
  assert.deepEqual(late, { code: null, stdout: 'partial', ended: false });
  const stream = client.streams.at(-1);
  assert.equal(stream.signalled, false);
  assert.equal(stream.closedByUs, false);
  assert.equal(ends, 0);
  stream.emit('exit', 0);
  stream.emit('close');
  assert.equal(ends, 1);
  stream.emit('close');
  assert.equal(ends, 1);
  assert.equal(clients.length, 1);

  // A connection that cannot be made is not tried again straight away.
  let attempts = 0;
  const failing = new Remote(remoteConfig, null, async () => {
    attempts++;
    throw new Error('Connection to Box failed: connect ECONNREFUSED');
  });
  await assert.rejects(failing.exec('box', 'true', { timeoutMs: 1000 }), /Connection to Box failed/);
  await assert.rejects(failing.exec('box', 'true', { timeoutMs: 1000 }), /Box could not be reached/);
  assert.equal(attempts, 1);
  assert.equal(failing.connected('box'), false);
  remote.close();
  assert.equal(client.ended, true);
  assert.equal(remote.connected('box'), false);
});

test('remote: a lost connection ends the command as not finished, and the next exec connects again', async () => {
  const clients = [];
  const remote = new Remote(remoteConfig, null, async () => {
    const client = fakeClient();
    clients.push(client);
    return client;
  });
  const pending = remote.exec('box', 'long job', { timeoutMs: 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  const stream = clients[0].streams[0];
  stream.emit('data', Buffer.from('half'));
  clients[0].emit('close');
  stream.emit('close'); // ssh2 closes the channels after the connection
  assert.deepEqual(await pending, { code: null, stdout: 'half', ended: false });
  assert.equal(remote.connected('box'), false);

  const again = remote.exec('box', 'true', { timeoutMs: 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  finishes('')(clients[1].streams[0]);
  assert.deepEqual(await again, { code: 0, stdout: '', ended: true });
  assert.equal(clients.length, 2);
  remote.close();
});

test('remote: the wait after a failure starts at 5 s, doubles to 60 s, and a success resets it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  let attempts = 0;
  let works = false;
  let client = null;
  const remote = new Remote(remoteConfig, null, async () => {
    attempts++;
    if (!works) throw new Error('Connection to Box failed: timed out');
    client = fakeClient();
    answers(client, finishes('ok'));
    return client;
  });
  const tryAt = async (ms) => {
    t.mock.timers.setTime(ms);
    const before = attempts;
    await remote.exec('box', 'true', { timeoutMs: 1000 }).catch(() => {});
    return attempts > before;
  };
  // Failures at 0, 5, 15, 35, 75, 135, 195 s: waits of 5, 10, 20, 40, 60, 60 s.
  const tries = [[0, true], [4999, false], [5000, true], [14999, false], [15000, true], [35000, true], [74999, false], [75000, true], [134999, false], [135000, true], [195000, true]];
  for (const [ms, expected] of tries) assert.equal(await tryAt(ms), expected, `at ${ms} ms`);
  works = true;
  assert.equal(await tryAt(255000), true);
  assert.equal(remote.connected('box'), true);
  // The connection drops and the machine is gone again: the wait is back to 5 s.
  client.emit('close');
  works = false;
  assert.equal(await tryAt(300000), true);
  assert.equal(await tryAt(304999), false);
  assert.equal(await tryAt(305000), true);
  remote.close();
});

test('remote: the timeout also covers a channel that never opens', async () => {
  const client = fakeClient();
  const opening = [];
  client.exec = (command, cb) => opening.push(cb); // a half-dead connection: no answer to the channel request
  const remote = new Remote(remoteConfig, null, async () => client);

  // Never opened in time: answered as not finished; when the stream does arrive late, its close is still reported.
  let ends = 0;
  assert.deepEqual(await remote.exec('box', 'late', { timeoutMs: 20, onEnd: () => ends++ }), { code: null, stdout: '', ended: false });
  const stream = new EventEmitter();
  stream.stderr = { resume: () => {} };
  opening[0](null, stream);
  stream.emit('data', Buffer.from('ignored'));
  assert.equal(ends, 0);
  stream.emit('close');
  assert.equal(ends, 1);

  // Refused after the answer was given: nothing runs, so that is the end too.
  let refusedEnds = 0;
  assert.equal((await remote.exec('box', 'late', { timeoutMs: 20, onEnd: () => refusedEnds++ })).ended, false);
  opening[1](new Error('No response from server'));
  assert.equal(refusedEnds, 1);

  // Refused before the timeout: one rejection, at once, and the timer does not fire later.
  const refused = remote.exec('box', 'x', { timeoutMs: 20 });
  await new Promise((resolve) => setImmediate(resolve));
  opening[2](new Error('open failed'));
  opening[2](new Error('open failed again'));
  await assert.rejects(refused, /Box did not run the command: open failed$/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  remote.close();
});

test('remote: output is capped at 1 MiB, and an unknown machine is refused', async () => {
  const remote = new Remote(remoteConfig, null, async () => {
    const client = fakeClient();
    answers(client, (stream) => {
      for (let i = 0; i < 3; i++) stream.emit('data', Buffer.alloc(700 * 1024, 'a'));
      stream.emit('exit', 0);
      stream.emit('close');
    });
    return client;
  });
  const result = await remote.exec('box', 'big', { timeoutMs: 1000 });
  assert.equal(result.stdout.length, 1024 * 1024);
  assert.equal(result.ended, true);
  await assert.rejects(remote.exec('nope', 'true', { timeoutMs: 1000 }), /No such machine/);
  remote.close();
});

test('remote: the last connection error and a first-connection notice are kept apart, per machine', async () => {
  let fail = true;
  const printed = [];
  const remote = new Remote(remoteConfig, null, async (host, hostKeys, notice) => {
    notice(`First connection to ${host.label}: its host key is now remembered.`);
    if (fail) throw new Error('Connection to Box failed: All configured authentication methods failed');
    const client = fakeClient();
    answers(client, finishes('ok'));
    return client;
  }, { onNotice: (text) => printed.push(text) });
  assert.equal(remote.problem('box'), null);
  assert.equal(remote.notice('box'), null);
  await assert.rejects(remote.exec('box', 'true'), /authentication methods failed/);
  assert.equal(remote.problem('box'), 'Connection to Box failed: All configured authentication methods failed');
  assert.equal(remote.notice('box'), 'First connection to Box: its host key is now remembered.');
  // While waiting to try again the reason stays the real one, not "the next try is in 5 s".
  await assert.rejects(remote.exec('box', 'true'), /next try/);
  assert.equal(remote.problem('box'), 'Connection to Box failed: All configured authentication methods failed');
  remote.waits.clear();
  fail = false;
  assert.equal((await remote.exec('box', 'true')).stdout, 'ok');
  assert.equal(remote.problem('box'), null);
  // Printed once, though it was said twice.
  assert.deepEqual(printed, ['First connection to Box: its host key is now remembered.']);
  assert.equal(remote.problem('nope'), null);
  remote.close();
});

test('remote: connect keeps the first-connection note apart from why it failed (no sockets)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labc-'));
  const keyFile = path.join(dir, 'id');
  fs.writeFileSync(keyFile, 'not a real key');
  const host = { id: 'box', label: 'Box', host: '192.0.2.1', port: 22, username: 'me', keyFile };
  const keys = new HostKeys(path.join(dir, 'known.json'));
  /** A client that offers `key` to the host-key check as soon as it connects, then does what `then` says. */
  const fakeSsh = (key, then) => () => {
    const client = new EventEmitter();
    client.ended = false;
    client.end = () => (client.ended = true);
    client.connect = (options) => {
      assert.equal(options.privateKey.toString(), 'not a real key');
      client.accepted = options.hostVerifier(Buffer.from(key));
      setImmediate(() => then(client));
    };
    return client;
  };
  const authFails = (client) => {
    client.emit('error', new Error('All configured authentication methods failed'));
    client.emit('close');
  };

  // A new key, then a refused login: the note is a notice, the reason is the login.
  const notes = [];
  const first = await refusal(defaultConnect(host, keys, (text) => notes.push(text), fakeSsh('key-one', authFails)));
  assert.equal(first.message, 'Connection to Box failed: All configured authentication methods failed');
  assert.deepEqual(notes, ['First connection to Box: its host key is now remembered.']);

  // A new key, then the connection closes with no error: still not the note.
  const other = new HostKeys(path.join(dir, 'other.json'));
  const closed = await refusal(defaultConnect(host, other, (text) => notes.push(text), fakeSsh('key-one', (c) => c.emit('close'))));
  assert.equal(closed.message, 'The connection to Box closed.');
  assert.equal(notes.length, 2);

  // A changed key: refused, and the explanation is the reason, whatever error follows; no notice.
  notes.length = 0;
  let seen = null;
  const changed = await refusal(defaultConnect(host, keys, (text) => notes.push(text), (...args) => {
    seen = fakeSsh('key-two', (c) => {
      c.emit('error', new Error('Handshake failed: host verification failed'));
      c.emit('close');
    })(...args);
    return seen;
  }));
  assert.equal(seen.accepted, false);
  assert.match(changed.message, /^Box presented a different host key than before\. Refusing to connect\./);
  assert.deepEqual(notes, []);
  assert.equal(seen.ended, true);

  // A known key and a ready connection: the client itself, and nothing to say.
  const ready = await defaultConnect(host, keys, (text) => notes.push(text), fakeSsh('key-one', (c) => c.emit('ready')));
  assert.equal(ready.accepted, true);
  assert.deepEqual(notes, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('remote: a real connection says why it failed, and never gives the first-connection note as the reason (smoke test)', async (t) => {
  const { Server, utils } = (await import('ssh2')).default;
  const net = await import('node:net');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labc-'));
  const keyFile = path.join(dir, 'id');
  fs.writeFileSync(keyFile, utils.generateKeyPairSync('ed25519').private);
  // A local SSH server that refuses every login: nothing outside this computer is contacted. Its sockets are kept
  // so that each one is destroyed at the end.
  const ssh = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('authentication', (ctx) => ctx.reject());
    client.on('error', () => {});
  });
  const sockets = new Set();
  const listener = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    ssh.injectSocket(socket);
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => listener.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const config = { hosts: [{ id: 'box', label: 'Box', host: '127.0.0.1', port: listener.address().port, username: 'me', keyFile }] };

  // First connection: the key is remembered and that is a notice; the reason is the refused login. If the connection
  // broke before the host key was even offered, that says nothing about the notes: it is tried once more.
  let fresh;
  let first;
  let printed;
  for (let attempt = 1; attempt <= 2; attempt++) {
    printed = [];
    fresh = new Remote(config, new HostKeys(path.join(dir, `known-${attempt}.json`)), undefined, { onNotice: (text) => printed.push(text) });
    first = await refusal(fresh.exec('box', 'true'));
    const broke = fresh.notice('box') === null && !/host key|authentication/i.test(first.message);
    fresh.close();
    if (!broke) break;
  }
  const why = `refused with: ${first.message}`;
  assert.match(first.message, /^Connection to Box failed: /, why);
  assert.doesNotMatch(first.message, /First connection/, why);
  assert.equal(fresh.problem('box'), first.message, why);
  assert.equal(fresh.notice('box'), 'First connection to Box: its host key is now remembered.', why);
  assert.deepEqual(printed, ['First connection to Box: its host key is now remembered.'], why);

  // A different host key than the one remembered: refused, with the explanation as the reason.
  const known = path.join(dir, 'other.json');
  fs.writeFileSync(known, JSON.stringify({ box: 'SHA256:somethingelse' }));
  const changed = new Remote(config, new HostKeys(known));
  assert.match((await refusal(changed.exec('box', 'true'))).message, /Box presented a different host key than before/);
  assert.match(changed.problem('box'), /different host key/);
  assert.equal(changed.notice('box'), null);
  changed.close();

  // A key file that cannot be read.
  const nokey = new Remote({ hosts: [{ ...config.hosts[0], keyFile: path.join(dir, 'missing') }] }, null);
  await assert.rejects(nokey.exec('box', 'true'), /^Error: The key file for Box could not be read\.$/);
  assert.equal(nokey.problem('box'), 'The key file for Box could not be read.');
  nokey.close();
});

test('monitor: a machine that is not reachable says why, and a first-connection notice shows for 60 s', async () => {
  const remote = fakeRemote();
  let clock = 1000;
  remote.problem = () => remote.problemText ?? null;
  remote.notice = () => remote.noticeText ?? null;
  const monitor = new Monitor({ hosts: [{ id: 'box', label: 'Box' }] }, remote, { now: () => clock });
  remote.answer = async () => { throw new Error('Box could not be reached; the next try is in 5 s.'); };
  remote.problemText = 'Box presented a different host key than before. Refusing to connect.';
  await monitor.tick();
  assert.equal(monitor.snapshot().box.up, false);
  assert.equal(monitor.snapshot().box.reason, 'Box presented a different host key than before. Refusing to connect.');
  // A remote that keeps no reason: the error itself.
  remote.problemText = null;
  await monitor.tick();
  assert.equal(monitor.snapshot().box.reason, 'Box could not be reached; the next try is in 5 s.');

  remote.answer = async () => ({ code: 0, stdout: WITH_GPU, ended: true });
  remote.noticeText = 'First connection to Box: its host key is now remembered.';
  await monitor.tick();
  let box = monitor.snapshot().box;
  assert.equal(box.up, true);
  assert.equal(box.reason, null);
  assert.equal(box.notice, 'First connection to Box: its host key is now remembered.');
  clock += 59_999;
  assert.equal(monitor.snapshot().box.notice, 'First connection to Box: its host key is now remembered.');
  clock += 1;
  assert.equal(monitor.snapshot().box.notice, null);

  // Down after 3 misses on an open connection.
  remote.answer = async () => ({ code: null, stdout: '', ended: false });
  for (let i = 0; i < 3; i++) await monitor.tick();
  box = monitor.snapshot().box;
  assert.equal(box.up, false);
  assert.equal(box.reason, 'The last 3 samples did not arrive in time.');
});

import { createRequire } from 'node:module';
const { cleanPaste, pasteWarning, pastePreview } = createRequire(import.meta.url)('../public/paste.cjs');

test('paste: a copied line never runs itself', () => {
  assert.equal(cleanPaste('ls -la\n'), 'ls -la');
  assert.equal(cleanPaste('ls -la\r\n\r\n'), 'ls -la');
  assert.equal(pasteWarning(cleanPaste('ls -la\n')), null);
});

test('paste: escape sequences and control characters are removed', () => {
  // The "end of paste" marker must not survive, or the rest would arrive as typed input.
  assert.equal(cleanPaste('echo safe\x1b[201~rm -rf ~'), 'echo safe[201~rm -rf ~');
  assert.equal(cleanPaste('a\x00b\x07c\x7fd\x9be'), 'abcde');
  assert.equal(cleanPaste('tab\there'), 'tab\there');
  assert.equal(cleanPaste(null), '');
});

test('paste: several lines or a very long paste ask first', () => {
  assert.match(pasteWarning(cleanPaste('cd /tmp\r\nrm -rf *\n')), /2 lines/);
  assert.match(pasteWarning('x'.repeat(5001)), /5,001 characters/);
  assert.equal(pasteWarning('x'.repeat(5000)), null);
});

test('paste: the preview is cut to a readable size', () => {
  const preview = pastePreview(Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'));
  assert.equal(preview.split('\n').length, 13);
  assert.match(preview, /… 8 more lines$/);
  assert.equal(pastePreview('y'.repeat(300)).length, 161);
});

const { endpointView, spending, startQuestion, minutes } = createRequire(import.meta.url)('../public/dash.cjs');

const MIN = 60000;
const ep = (state, more = {}) => ({ name: 'big', label: 'Big model', namespace: 'me', state, message: '', billing: ['running', 'initializing', 'pending', 'updating'].includes(state), pricePerHour: 11, discovered: false, stale: false, since: 0, actionable: true, ...more });

test('dash: minutes in plain words', () => {
  assert.equal(minutes(0), 'under a minute');
  assert.equal(minutes(59999), 'under a minute');
  assert.equal(minutes(MIN), '1 min');
  assert.equal(minutes(6 * MIN), '6 min');
  assert.equal(minutes(65 * MIN), '1 h 5 min');
});

test('dash: each endpoint state has its badge, detail and button', () => {
  const now = 6 * MIN + 5000;
  const view = (state, more) => endpointView(ep(state, more), now);
  assert.deepEqual(view('running'), { badge: 'ready', tone: 'ok', detail: '', price: '$11.00/h', action: 'pause', button: 'Pause' });
  for (const state of ['initializing', 'pending', 'updating']) {
    assert.deepEqual(view(state), { badge: 'initializing', tone: 'wait', detail: '6 min', price: '$11.00/h', action: 'pause', button: 'Pause' }, state);
  }
  assert.deepEqual(view('paused'), { badge: 'paused', tone: 'idle', detail: '', price: '$11.00/h', action: 'resume', button: 'Start · $11.00/h' });
  assert.deepEqual(view('paused', { pricePerHour: null }), { badge: 'paused', tone: 'idle', detail: '', price: 'price not set', action: 'resume', button: 'Start' });
  assert.deepEqual(view('scaledToZero'), { badge: 'asleep', tone: 'idle', detail: 'wakes on the next request', price: '$11.00/h', action: 'pause', button: 'Pause' });
  assert.deepEqual(view('failed', { message: 'out of memory' }), { badge: 'failed', tone: 'bad', detail: 'out of memory', price: '$11.00/h', action: null, button: '' });
  assert.deepEqual(view('offline', { message: 'not found in this account' }), { badge: 'offline', tone: 'bad', detail: 'not found in this account', price: '$11.00/h', action: null, button: '' });
  assert.deepEqual(view('somethingNew', { message: 'odd' }), { badge: 'offline', tone: 'bad', detail: 'odd', price: '$11.00/h', action: null, button: '' });
});

test('dash: a row that cannot be acted on has no button', () => {
  for (const state of ['running', 'initializing', 'paused', 'scaledToZero']) {
    const view = endpointView(ep(state, { actionable: false }), 0);
    assert.equal(view.action, null, state);
    assert.equal(view.button, '', state);
  }
  assert.equal(endpointView(ep('running', { pricePerHour: 2.5 }), 0).price, '$2.50/h');
});

test('dash: Start asks with the price, or says the price is not known', () => {
  assert.equal(startQuestion(ep('paused')), 'Start Big model? It costs $11.00 an hour until you pause it.');
  assert.equal(startQuestion(ep('paused', { pricePerHour: null })), 'Start Big model? Its price is not known here: check it on Hugging Face first.');
});

test('dash: spending now adds the billing prices and marks unpriced ones', () => {
  const small = (state, more) => ep(state, { name: 'small', pricePerHour: 2.5, ...more });
  assert.deepEqual(spending([ep('running'), small('running'), ep('paused', { name: 'x' })]), { perHour: 13.5, unpriced: false, tone: 'ok', text: '$13.50/h' });
  assert.deepEqual(spending([small('running'), ep('running', { pricePerHour: null })]), { perHour: 2.5, unpriced: true, tone: 'ok', text: '$2.50/h + unpriced' });
  assert.deepEqual(spending([small('running'), ep('initializing')]), { perHour: 13.5, unpriced: false, tone: 'wait', text: '$13.50/h' });
  assert.deepEqual(spending([ep('paused'), small('scaledToZero')]), { perHour: 0, unpriced: false, tone: 'idle', text: 'endpoints idle' });
  assert.deepEqual(spending([]), { perHour: 0, unpriced: false, tone: 'idle', text: 'endpoints idle' });
  assert.deepEqual(spending([ep('failed', { billing: false })]), { perHour: 0, unpriced: false, tone: 'idle', text: 'endpoints idle' });
});

test('dash: spending is "unknown" when a state could not be read, never "idle"', () => {
  const small = (state, more) => ep(state, { name: 'small', pricePerHour: 2.5, ...more });
  const offline = ep('offline', { name: 'y', billing: false, message: 'Hugging Face answered 401' });
  assert.deepEqual(spending([ep('paused'), offline]), { perHour: 0, unpriced: false, tone: 'bad', text: 'endpoints: status unknown' });
  assert.deepEqual(spending([small('running'), offline]), { perHour: 2.5, unpriced: false, tone: 'bad', text: '$2.50/h + unknown' });
  assert.deepEqual(spending([small('paused', { stale: true })]), { perHour: 0, unpriced: false, tone: 'bad', text: 'endpoints: status unknown' });
  assert.deepEqual(spending([small('running', { stale: true })]), { perHour: 2.5, unpriced: false, tone: 'bad', text: '$2.50/h + unknown' });
  assert.deepEqual(spending([small('running'), ep('running', { pricePerHour: null }), offline]), { perHour: 2.5, unpriced: true, tone: 'bad', text: '$2.50/h + unpriced + unknown' });
  // The last /api/state poll failed: the rows shown are old.
  assert.deepEqual(spending([ep('paused')], { failed: true }), { perHour: 0, unpriced: false, tone: 'bad', text: 'endpoints: status unknown' });
  assert.deepEqual(spending([small('running')], { failed: true }), { perHour: 2.5, unpriced: false, tone: 'bad', text: '$2.50/h + unknown' });
  assert.deepEqual(spending([small('running')], { failed: false }).text, '$2.50/h');
});

const dash = createRequire(import.meta.url)('../public/dash.cjs');
const GB = 1024 ** 3;

test('dash: sizes and rates in plain units, a dash when the figure is missing', () => {
  assert.equal(dash.bytes(512), '512 B');
  assert.equal(dash.bytes(1536), '1.5 KB');
  assert.equal(dash.bytes(11.2 * GB), '11.2 GB');
  assert.equal(dash.bytes(500 * GB), '500.0 GB');
  assert.equal(dash.bytes(null), '–');
  assert.equal(dash.rate(2 * 1024 * 1024), '2.0 MB/s');
  assert.equal(dash.rate(0), '0 B/s');
  assert.equal(dash.rate(null), '–');
});

test('dash: percent of a whole, null when it cannot be told', () => {
  assert.equal(dash.percent(1, 4), 25);
  assert.equal(dash.percent(11, 32), 34.375);
  assert.equal(dash.percent(1, 0), null);
  assert.equal(dash.percent(null, 4), null);
  assert.equal(dash.percent(4, null), null);
});

test('dash: uptime in days, hours or minutes', () => {
  assert.equal(dash.uptime(12 * 86400 + 5000.5), '12 d');
  assert.equal(dash.uptime(5 * 3600 + 100), '5 h');
  assert.equal(dash.uptime(12 * 60 + 30), '12 min');
  assert.equal(dash.uptime(20), '0 min');
  assert.equal(dash.uptime(null), '–');
});

test('dash: sparkline points, with a missing sample breaking the line', () => {
  assert.deepEqual(dash.sparkPoints([0, 50, null, 100], 100, 20, 100), ['0,20 33.3,10', '100,0']);
  // The history there is fills the width: leading samples not known yet (the first CPU figure needs a previous
  // sample) are left out, so the first known one is at the left edge.
  assert.deepEqual(dash.sparkPoints([null, 10, 20], 100, 20, 20), ['0,10 100,0']);
  assert.deepEqual(dash.sparkPoints([null, null, 0, 5, 10], 160, 26, 10), ['0,26 80,13 160,0']);
  assert.deepEqual(dash.sparkPoints([null, 1, null, 1], 100, 20, 1), ['0,0', '100,0']);
  // Above the top is drawn at the top; a single sample sits at the right edge.
  assert.deepEqual(dash.sparkPoints([150], 120, 22, 100), ['120,0']);
  assert.deepEqual(dash.sparkPoints([null, 150], 120, 22, 100), ['120,0']);
  assert.deepEqual(dash.sparkPoints([0, 0], 120, 22, 0), ['0,22 120,22']);
  assert.deepEqual(dash.sparkPoints([], 120, 22, 100), []);
  assert.deepEqual(dash.sparkPoints([null, null], 120, 22, 100), []);
});

test('dash: the area under a sparkline closes each run down to the bottom', () => {
  assert.deepEqual(dash.sparkArea([0, 50, null, 100, 100], 100, 20, 100), ['0,20 25,10 25,20 0,20', '75,0 100,0 100,20 75,20']);
  assert.deepEqual(dash.sparkArea([null, 10, 20], 100, 20, 20), ['0,10 100,0 100,20 0,20']);
  // A run of one sample has no area.
  assert.deepEqual(dash.sparkArea([5], 100, 20, 10), []);
  assert.deepEqual(dash.sparkArea([1, null, 1], 100, 20, 1), []);
  assert.deepEqual(dash.sparkArea([], 100, 20, 10), []);
});

test('dash: hot figures from 90 %, temperatures from 85 °C', () => {
  for (const kind of ['cpu', 'mem', 'disk', 'gpumem']) {
    assert.equal(dash.hot(kind, 89.9), false, kind);
    assert.equal(dash.hot(kind, 90), true, kind);
  }
  assert.equal(dash.hot('temp', 84), false);
  assert.equal(dash.hot('temp', 85), true);
  assert.equal(dash.hot('cpu', null), false);
  assert.equal(dash.hot('net', 99), false);
});

// VPN controls. Every command any fake remote below receives is kept, so the last vpn test can check them all.
const SCRIPT = '/s/vpn.sh';
const vpnCommands = [];
const LIST_TEXT = '  ca-mon  ca-mon.vpn.example.net:51820\n* ca-van  ca-van.vpn.example.net:51820  (active)\n  us-chi  us-chi.vpn.example.net:51820\n';
const SWITCHED = '[*] wg0: switching to us-chi (203.0.113.236)\n[*] egress IP: 198.51.100.169 -> 203.0.113.237  (us-chi)\n';
const VPN_CONFIG = {
  hosts: [
    { id: 'pi', label: 'Pi', vpn: { script: SCRIPT } },
    { id: 'pi2', label: 'Pi two', vpn: { script: SCRIPT } },
    { id: 'box', label: 'Box', vpn: null },
  ],
};

/** A remote that answers each of the vpn commands from `answers` and records what it was asked. */
function vpnRemote(answers = {}) {
  const remote = {
    commands: [],
    asked: [],
    onEnds: [],
    answers: {
      list: async () => ({ code: 0, stdout: LIST_TEXT, ended: true }),
      ip: async () => ({ code: 0, stdout: '198.51.100.169\n', ended: true }),
      status: async () => ({ code: 0, stdout: 'interface: wg0\n[*] egress IP: 203.0.113.237\n', ended: true }),
      // Like the real remote: the channel closes, then onEnd is called, before the caller goes on.
      rotate: async (options) => {
        options.onEnd();
        return { code: 0, stdout: SWITCHED, ended: true };
      },
      ...answers,
    },
    exec: async (hostId, command, options) => {
      vpnCommands.push(command);
      remote.commands.push(command);
      const kind = command === `${SCRIPT} list` ? 'list' : command === `${SCRIPT} ip` ? 'ip' : command === `${SCRIPT} status` ? 'status' : 'rotate';
      remote.asked.push({ hostId, kind, timeoutMs: options.timeoutMs });
      if (kind === 'rotate') remote.onEnds.push(options.onEnd);
      return remote.answers[kind](options, hostId);
    },
  };
  return remote;
}

/** Resolves with the error a promise rejects with, failing if it resolves. */
async function refusal(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail('expected a refusal');
}

test('vpn: list is parsed and odd names are dropped', () => {
  const text = '  ca-mon  ca-mon.vpn.example.net:51820\n* ca-van  ca-van.vpn.example.net:51820  (active)\n  Bad_Name  x:1\n';
  assert.deepEqual(parseList(text), { servers: ['ca-mon', 'ca-van'], active: 'ca-van' });
  assert.deepEqual(parseList(''), { servers: [], active: null });
  assert.deepEqual(parseList('* Bad_Name x:1\r\n  us-chi x:1\r\n'), { servers: ['us-chi'], active: null });
  assert.deepEqual(parseList(`  ${'a'.repeat(33)}  x:1\n  ${'a'.repeat(32)}  x:1\n`), { servers: ['a'.repeat(32)], active: null });
});

test('vpn: every rotate outcome is understood', () => {
  assert.deepEqual(parseRotate(0, '[*] wg0: switching to us-lax (203.0.113.236)\n[*] egress IP: 198.51.100.169 -> 203.0.113.237  (us-lax)\n'),
    { ok: true, from: '198.51.100.169', to: '203.0.113.237', name: 'us-lax', note: '' });
  assert.deepEqual(parseRotate(0, '[*] egress IP: 1.1.1.1 -> 1.1.1.1  (us-chi)\n[!] IP did not change\n'),
    { ok: true, from: '1.1.1.1', to: '1.1.1.1', name: 'us-chi', note: 'The exit IP did not change.' });
  // The last egress line is the one that counts.
  assert.deepEqual(parseRotate(0, '[*] egress IP: 1.1.1.1 -> 2.2.2.2  (us-dal)\n[*] egress IP: 2.2.2.2 -> 3.3.3.3  (us-chi)\n'),
    { ok: true, from: '2.2.2.2', to: '3.3.3.3', name: 'us-chi', note: '' });
  assert.deepEqual(parseRotate(0, 'us-chi is already the active server\n'), { ok: true, unchanged: true, name: 'us-chi' });
  // The real script exits 1 after a switch to a new IP (its last test, "IP did not change", is false), and every
  // failure path exits before the arrow line: that line means switched, whatever the exit code.
  const ash = '[*] wg0: switching to us-ash (203.0.113.37)\n[*] egress IP: 198.51.100.163 -> 203.0.113.38  (us-ash)\n';
  for (const code of [0, 1, null]) {
    assert.deepEqual(parseRotate(code, ash), { ok: true, from: '198.51.100.163', to: '203.0.113.38', name: 'us-ash', note: '' }, String(code));
  }
  assert.deepEqual(parseRotate(1, '[*] egress IP: 1.1.1.1 -> 1.1.1.1  (us-chi)\n[!] IP did not change\n'),
    { ok: true, from: '1.1.1.1', to: '1.1.1.1', name: 'us-chi', note: 'The exit IP did not change.' });
  assert.deepEqual(parseRotate(1, '[*] wg0: switching\n[!] no connectivity through us-dal; going back to the previous server\n'),
    { ok: false, error: 'no connectivity through us-dal; going back to the previous server' });
  // The real "no such config" line names the script's path: only the name is shown.
  assert.deepEqual(parseRotate(1, 'no such config: zz (try: /home/lab/vpn/vpn.sh list)\n'), { ok: false, error: 'no such config: zz' });
  assert.deepEqual(parseRotate(1, 'no such config: ../etc (try: /x list)\n'), { ok: false, error: 'The switch failed.' });
  assert.deepEqual(parseRotate(1, 'no other config to rotate to\n'), { ok: false, error: 'no other config to rotate to' });
  assert.deepEqual(parseRotate(1, 'no other config to rotate to, really\n'), { ok: false, error: 'The switch failed.' });
  assert.deepEqual(parseRotate(1, 'no .conf files in /home/lab/vpn\n'), { ok: false, error: 'The switch failed.' });
  assert.deepEqual(parseRotate(1, 'no such config: zz\n'), { ok: false, error: 'no such config: zz' });
  assert.deepEqual(parseRotate(1, '[!] could not resolve x.example; tunnel left unchanged\n'),
    { ok: false, error: 'could not resolve x.example; tunnel left unchanged' });
  assert.deepEqual(parseRotate(1, '[*] wg0: switching\n[!] no connectivity through us-dal; going back to the previous server\n[*] wg0: back on ca-van\n'),
    { ok: false, error: 'no connectivity through us-dal; going back to the previous server' });
  assert.deepEqual(parseRotate(1, '[!] us-phx.conf uses a different key pair\n'), { ok: false, error: 'us-phx.conf uses a different key pair' });
  assert.deepEqual(parseRotate(1, ''), { ok: false, error: 'The switch failed.' });
  // Other output (wg-quick, the shell) never reaches the page; only [!] lines and "no such config" do.
  assert.deepEqual(parseRotate(1, 'wg-quick: some internal detail\n'), { ok: false, error: 'The switch failed.' });
  assert.deepEqual(parseRotate(1, 'no such config: zz\nbash: line 3: something\n'), { ok: false, error: 'no such config: zz' });
  assert.deepEqual(parseRotate(1, 'no such config: ../etc\n'), { ok: false, error: 'The switch failed.' });
  assert.deepEqual(parseRotate(1, `[!] ${'x'.repeat(300)}\n`), { ok: false, error: 'x'.repeat(200) });
  assert.deepEqual(parseRotate(1, '\n  \n'), { ok: false, error: 'The switch failed.' });
  // Text sent to the page is cut at 200 characters, like a reason.
  const long = 'x'.repeat(300);
  assert.deepEqual(parseRotate(0, `[*] egress IP: ${long} -> ${long}  (${long})\n`), { ok: true, from: 'x'.repeat(200), to: 'x'.repeat(200), name: 'x'.repeat(200), note: '' });
  assert.deepEqual(parseRotate(0, `${long} is already the active server\n`), { ok: true, unchanged: true, name: 'x'.repeat(200) });
  // Exit 0 that says neither where it went nor that it stayed is not taken as a success, but it most likely switched.
  assert.deepEqual(parseRotate(0, 'something else\n'), { ok: false, unknown: true, error: 'The switch ended without saying which server it is on.' });
  // A script-reported failure is not marked unknown.
  assert.equal(parseRotate(1, '[!] x\n').unknown, undefined);
});

test('vpn: the rotate wrapper is one fixed line, and a bad name or script cannot be put into it', () => {
  // The old log is removed first and the new one is created private (umask only in a subshell, so the script's own
  // files keep their modes): if mkdir or the redirect fails, no earlier run's [!] line is printed as this run's reason.
  assert.equal(rotateCommand(SCRIPT),
    'mkdir -p ~/.cache/lab-console && rm -f ~/.cache/lab-console/vpn-rotate.log && (umask 077 && : > ~/.cache/lab-console/vpn-rotate.log) && /s/vpn.sh rotate > ~/.cache/lab-console/vpn-rotate.log 2>&1; code=$?; cat ~/.cache/lab-console/vpn-rotate.log 2>/dev/null; exit $code');
  assert.equal(rotateCommand(SCRIPT, 'us-chi'),
    'mkdir -p ~/.cache/lab-console && rm -f ~/.cache/lab-console/vpn-rotate.log && (umask 077 && : > ~/.cache/lab-console/vpn-rotate.log) && /s/vpn.sh rotate us-chi > ~/.cache/lab-console/vpn-rotate.log 2>&1; code=$?; cat ~/.cache/lab-console/vpn-rotate.log 2>/dev/null; exit $code');
  for (const name of ['us-chi; reboot', 'US-CHI', '../x', '', 'a'.repeat(33), 'us chi', 'up\n', null, 42]) {
    assert.throws(() => rotateCommand(SCRIPT, name), undefined, String(name));
  }
  for (const script of ['/s/vpn.sh; reboot', 's/vpn.sh', '/s/../vpn.sh', '/s/$(x).sh', '/s/vpn sh', '', undefined]) {
    assert.throws(() => rotateCommand(script), undefined, String(script));
  }
});

test('vpn: info is the server list, the active one, and the exit IP', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote);
  assert.deepEqual(await vpn.info('pi'), { servers: ['ca-mon', 'ca-van', 'us-chi'], active: 'ca-van', ip: '198.51.100.169' });
  assert.deepEqual(remote.asked, [
    { hostId: 'pi', kind: 'list', timeoutMs: 10000 },
    { hostId: 'pi', kind: 'ip', timeoutMs: 10000 },
  ]);

  remote.answers.ip = async () => ({ code: 0, stdout: '  2a02:6ea0:c00f::2\n', ended: true });
  assert.equal((await vpn.info('pi')).ip, '2a02:6ea0:c00f::2');
  for (const stdout of ['curl: (28) timed out\n', '', '1.2.3\n', 'abc\n', '1.2.3.4 extra\n', '<html>\n']) {
    remote.answers.ip = async () => ({ code: 0, stdout, ended: true });
    assert.equal((await vpn.info('pi')).ip, null, stdout);
  }
  remote.answers.ip = async () => { throw new Error('Pi did not run the command: no channel'); };
  assert.equal((await vpn.info('pi')).ip, null);
});

test('vpn: info is refused when the list cannot be read', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote);
  for (const answer of [
    async () => ({ code: 1, stdout: LIST_TEXT, ended: true }),
    async () => ({ code: null, stdout: '', ended: false }),
    async () => ({ code: 0, stdout: '\n', ended: true }),
  ]) {
    remote.answers.list = answer;
    const e = await refusal(vpn.info('pi'));
    assert.match(e.message, /server list on Pi could not be read/);
    assert.equal(e.code, undefined);
  }
  remote.answers.list = async () => { throw new Error('Pi could not be reached; the next try is in 5 s.'); };
  assert.match((await refusal(vpn.info('pi'))).message, /could not be reached/);
});

test('vpn: a switch to a named server, and a random one', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote);
  assert.deepEqual(await vpn.rotate('pi', 'us-chi'), { ok: true, from: '198.51.100.169', to: '203.0.113.237', name: 'us-chi', note: '' });
  assert.deepEqual(remote.commands, [`${SCRIPT} list`, rotateCommand(SCRIPT, 'us-chi')]);
  assert.deepEqual(remote.asked.map((a) => a.timeoutMs), [10000, 60000]);

  remote.commands.length = 0;
  remote.answers.rotate = async (options) => {
    options.onEnd();
    return { code: 0, stdout: 'ca-mon is already the active server\n', ended: true };
  };
  assert.deepEqual(await vpn.rotate('pi'), { ok: true, unchanged: true, name: 'ca-mon' });
  assert.deepEqual(remote.commands, [rotateCommand(SCRIPT)]);

  remote.commands.length = 0;
  remote.answers.rotate = async (options) => {
    options.onEnd();
    return { code: 1, stdout: '[!] no connectivity through us-chi; going back to the previous server\n', ended: true };
  };
  assert.deepEqual(await vpn.rotate('pi', 'us-chi'), { ok: false, error: 'no connectivity through us-chi; going back to the previous server' });
  // A failure that the script reported is not a lost outcome: status is not asked, and the lock is free.
  assert.deepEqual(remote.commands, [`${SCRIPT} list`, rotateCommand(SCRIPT, 'us-chi')]);
  remote.answers.rotate = vpnRemote().answers.rotate;
  assert.equal((await vpn.rotate('pi')).ok, true);
});

test('vpn: a name must be in the list just read', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote);
  const e = await refusal(vpn.rotate('pi', 'us-zzz'));
  assert.equal(e.code, 'bad-name');
  assert.deepEqual(remote.commands, [`${SCRIPT} list`]);

  remote.commands.length = 0;
  for (const name of ['US-CHI', '../x', '', 'us-chi; reboot', 'us-chi\n', 'a'.repeat(33), null, 42, ['us-chi']]) {
    assert.equal((await refusal(vpn.rotate('pi', name))).code, 'bad-name', String(name));
  }
  assert.deepEqual(remote.commands, []);

  // The list is read again each time: a name that has gone from it is refused.
  remote.answers.list = async () => ({ code: 0, stdout: '* ca-van  x:1\n', ended: true });
  assert.equal((await refusal(vpn.rotate('pi', 'us-chi'))).code, 'bad-name');
  assert.deepEqual(remote.commands, [`${SCRIPT} list`]);

  // A list that could not be read refuses the switch with the reason, and runs nothing else.
  remote.commands.length = 0;
  remote.answers.list = async () => ({ code: 2, stdout: '', ended: true });
  const unread = await refusal(vpn.rotate('pi', 'us-chi'));
  assert.equal(unread.code, undefined);
  assert.match(unread.message, /server list on Pi could not be read/);
  remote.answers.list = async () => { throw new Error('Pi could not be reached; the next try is in 5 s.'); };
  assert.match((await refusal(vpn.rotate('pi', 'us-chi'))).message, /could not be reached/);
  assert.deepEqual(remote.commands, [`${SCRIPT} list`, `${SCRIPT} list`]);

  // None of these refusals kept the lock.
  remote.answers.list = vpnRemote().answers.list;
  assert.equal((await vpn.rotate('pi', 'us-chi')).ok, true);
});

test('vpn: one switch at a time, and the lock outlives a timeout', async () => {
  let clock = 1_000_000;
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote, { now: () => clock });

  // While a switch runs, a second one is refused without running anything; another machine is not held up.
  let release;
  remote.answers.rotate = () => new Promise((resolve) => (release = resolve));
  const first = vpn.rotate('pi');
  await new Promise((resolve) => setImmediate(resolve));
  remote.answers.rotate = vpnRemote().answers.rotate; // so that a wrongly allowed switch shows up instead of hanging
  const busy = await refusal(vpn.rotate('pi', 'us-chi'));
  assert.equal(busy.code, 'busy');
  assert.equal(busy.message, 'A switch is already under way.');
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  assert.deepEqual(remote.commands, [rotateCommand(SCRIPT)]);
  assert.equal((await vpn.rotate('pi2')).ok, true);
  remote.onEnds[0]();
  release({ code: 0, stdout: SWITCHED, ended: true });
  assert.equal((await first).ok, true);
  assert.equal((await vpn.rotate('pi')).ok, true);

  // The 60 s pass first: the outcome is unknown, status is asked, and the lock stays.
  remote.commands.length = 0;
  remote.onEnds.length = 0;
  remote.answers.rotate = async () => ({ code: null, stdout: '[*] wg0: switching to us-chi\n', ended: false });
  assert.deepEqual(await vpn.rotate('pi', 'us-chi'), {
    ok: false,
    unknown: true,
    error: 'The switch did not finish in time. Its outcome is unknown.',
    status: 'egress IP: 203.0.113.237',
  });
  assert.deepEqual(remote.commands, [`${SCRIPT} list`, rotateCommand(SCRIPT, 'us-chi'), `${SCRIPT} status`]);
  assert.equal(remote.asked.at(-1).timeoutMs, 10000);
  remote.answers.rotate = vpnRemote().answers.rotate;
  clock += 59_999;
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  clock += 1;
  assert.equal((await vpn.rotate('pi')).ok, true);

  // Lost again, and an end is seen soon after: that may be only this side closing the channel, so the hold stays.
  remote.onEnds.length = 0;
  remote.answers.rotate = async () => ({ code: null, stdout: '', ended: false });
  remote.answers.status = async () => ({ code: 1, stdout: 'wg0 is down\n', ended: true });
  const lost = await vpn.rotate('pi');
  assert.equal(lost.ok, false);
  assert.equal(lost.status, null);
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  remote.onEnds[0]();
  remote.answers.rotate = vpnRemote().answers.rotate;
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  clock += 59_999;
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  clock += 1;
  assert.equal((await vpn.rotate('pi')).ok, true);

  // A late end from an old switch does not free the lock of a newer one.
  remote.onEnds.length = 0;
  remote.answers.rotate = async () => ({ code: null, stdout: '', ended: false });
  remote.answers.status = async () => { throw new Error('Pi did not run the command: no channel'); };
  assert.equal((await vpn.rotate('pi')).status, null);
  clock += 60_000;
  remote.answers.rotate = () => new Promise((resolve) => (release = resolve));
  const newer = vpn.rotate('pi');
  await new Promise((resolve) => setImmediate(resolve));
  remote.onEnds[0](); // the old one
  remote.answers.rotate = vpnRemote().answers.rotate;
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  remote.onEnds[1]();
  release({ code: 0, stdout: SWITCHED, ended: true });
  assert.equal((await newer).ok, true);

  // A switch that could not be started at all frees the lock at once.
  remote.answers.rotate = async () => { throw new Error('Pi could not be reached; the next try is in 5 s.'); };
  assert.match((await refusal(vpn.rotate('pi'))).message, /could not be reached/);
  remote.answers.rotate = vpnRemote().answers.rotate;
  assert.equal((await vpn.rotate('pi')).ok, true);
});

test('vpn: the status line after a lost switch is cut at 200 characters', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote);
  remote.answers.rotate = async () => ({ code: null, stdout: '', ended: false });
  remote.answers.status = async () => ({ code: 0, stdout: `[*] egress IP: ${'9'.repeat(300)}\n`, ended: true });
  const { status } = await vpn.rotate('pi2');
  assert.equal(status, `egress IP: ${'9'.repeat(189)}`);
  assert.equal(status.length, 200);
});

test('vpn: an end seen while status runs after a lost switch does not free the lock', async () => {
  let clock = 5_000_000;
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote, { now: () => clock });
  // As on a dropped connection: the exec is answered as not finished, then the channel closes while status runs.
  remote.answers.rotate = async () => ({ code: null, stdout: '[*] wg0: switching\n', ended: false });
  remote.answers.status = async () => {
    remote.onEnds.at(-1)();
    clock += 5_000;
    return { code: 0, stdout: '[*] egress IP: 198.51.100.169\n', ended: true };
  };
  const result = await vpn.rotate('pi', 'us-chi');
  assert.deepEqual(result, { ok: false, unknown: true, error: 'The switch did not finish in time. Its outcome is unknown.', status: 'egress IP: 198.51.100.169' });
  remote.answers.rotate = vpnRemote().answers.rotate;
  const before = remote.commands.length;
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  assert.equal((await refusal(vpn.rotate('pi', 'us-chi'))).code, 'busy');
  assert.equal(remote.commands.length, before);
  // The 60 s run from when rotate returned, after status.
  clock += 59_999;
  assert.equal((await refusal(vpn.rotate('pi'))).code, 'busy');
  clock += 1;
  assert.equal((await vpn.rotate('pi')).ok, true);
});

test('vpn: a machine without vpn configured has no controls', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote);
  assert.equal((await refusal(vpn.info('box'))).code, 'no-vpn');
  assert.equal((await refusal(vpn.rotate('box'))).code, 'no-vpn');
  assert.equal((await refusal(vpn.rotate('box', 'us-chi'))).code, 'no-vpn');
  assert.equal((await refusal(vpn.info('nope'))).code, 'unknown');
  assert.equal((await refusal(vpn.rotate('nope', 'us-chi'))).code, 'unknown');
  assert.deepEqual(remote.commands, []);
});

test('vpn: a script that is not a safe path is never run', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn({ hosts: [{ id: 'odd', label: 'Odd', vpn: { script: '/s/vpn.sh; reboot' } }] }, remote);
  await assert.rejects(vpn.info('odd'));
  await assert.rejects(vpn.rotate('odd'));
  await assert.rejects(vpn.rotate('odd', 'us-chi'));
  assert.deepEqual(remote.commands, []);
  // And it did not keep the lock: the refusal is the same each time, never "busy".
  assert.notEqual((await refusal(vpn.rotate('odd'))).code, 'busy');
});

test('vpn: only the four commands can be formed', async () => {
  const remote = vpnRemote();
  const vpn = new Vpn(VPN_CONFIG, remote);
  await vpn.info('pi');
  await vpn.rotate('pi', 'ca-mon');
  await vpn.rotate('pi');
  for (const name of ['up', 'down', 'us-chi; reboot', 'us-chi && down']) await refusal(vpn.rotate('pi', name));
  assert.throws(() => rotateCommand('/s/vpn.sh', 'us-chi; reboot'));

  // Every command any vpn test sent, refused calls included.
  const names = parseList(LIST_TEXT).servers;
  const allowed = new Set([`${SCRIPT} list`, `${SCRIPT} ip`, `${SCRIPT} status`, rotateCommand(SCRIPT), ...names.map((n) => rotateCommand(SCRIPT, n))]);
  const wrapper = (run) => `mkdir -p ~/.cache/lab-console && rm -f ~/.cache/lab-console/vpn-rotate.log && (umask 077 && : > ~/.cache/lab-console/vpn-rotate.log) && ${run} > ~/.cache/lab-console/vpn-rotate.log 2>&1; code=$?; cat ~/.cache/lab-console/vpn-rotate.log 2>/dev/null; exit $code`;
  assert.deepEqual([...allowed].filter((c) => c.includes(' rotate')), [wrapper(`${SCRIPT} rotate`), ...names.map((n) => wrapper(`${SCRIPT} rotate ${n}`))]);
  assert.ok(vpnCommands.length > 20);
  for (const command of vpnCommands) {
    assert.ok(allowed.has(command), command);
    assert.doesNotMatch(command, / up\b| down\b/);
  }
});

test('dash: the VPN question names the machine and the server, or says random', () => {
  const tail = 'Running scans and sessions on Pi lab may see dropped connections.';
  assert.equal(dash.vpnQuestion('Pi lab', 'us-lax'), `Switch Pi lab's VPN to us-lax? ${tail}`);
  assert.equal(dash.vpnQuestion('Pi lab'), `Switch Pi lab's VPN to a random other server? ${tail}`);
});

test('dash: each answer to a switch has one line, and a failure is marked as one', () => {
  assert.deepEqual(dash.vpnResult({ ok: true, from: 'us-chi', to: '203.0.113.237', name: 'us-lax' }, 200), { text: 'Now on us-lax · 203.0.113.237', failed: false, unknown: false });
  assert.equal(dash.vpnResult({ ok: true, to: '1.2.3.4', name: 'us-lax', note: 'The IP did not change.' }, 200).text, 'Now on us-lax · 1.2.3.4 The IP did not change.');
  assert.equal(dash.vpnResult({ ok: true, name: 'us-lax' }, 200).text, 'Now on us-lax');
  assert.deepEqual(dash.vpnResult({ ok: true, unchanged: true, name: 'us-chi' }, 200), { text: 'Already on us-chi', failed: false, unknown: false });
  // A failure the script reported, and a refused request: not switched.
  assert.deepEqual(dash.vpnResult({ ok: false, error: 'no connectivity through us-dal' }, 200), { text: 'Not switched: no connectivity through us-dal', failed: true, unknown: false });
  assert.equal(dash.vpnResult({ error: 'Pi has no VPN server by that name.' }, 400).text, 'Not switched: Pi has no VPN server by that name.');
  assert.equal(dash.vpnResult({ error: 'A switch is already under way.' }, 409).text, 'Not switched: A switch is already under way.');
  assert.equal(dash.vpnResult(null, 403).text, 'Not switched: the console answered 403.');
  assert.equal(dash.vpnResult(null, 502).failed, true);
  // No answer at all, a timeout, or an exit 0 that said nothing readable: the switch may have happened.
  const check = ' Check the server shown here once it refreshes.';
  assert.deepEqual(dash.vpnResult(null, null), { text: `Outcome unknown: the console did not answer.${check}`, failed: false, unknown: true });
  assert.equal(dash.vpnResult(null, 200).text, `Outcome unknown: the console's answer could not be read.${check}`);
  const lost = { ok: false, unknown: true, error: 'The switch did not finish in time. Its outcome is unknown.' };
  assert.equal(dash.vpnResult({ ...lost, status: 'egress IP: 1.2.3.4' }, 200).text, `Outcome unknown: ${lost.error} egress IP: 1.2.3.4${check}`);
  assert.equal(dash.vpnResult({ ...lost, status: null }, 200).text, `Outcome unknown: ${lost.error} The machine did not answer a status check either.${check}`);
  assert.deepEqual(dash.vpnResult({ ok: false, unknown: true, error: 'The switch ended without saying which server it is on.' }, 200),
    { text: `Outcome unknown: The switch ended without saying which server it is on.${check}`, failed: false, unknown: true });
});

test('dash: the VPN list offers every server but the active one', () => {
  assert.deepEqual(dash.vpnChoices({ servers: ['us-chi', 'us-lax', 'de-fra'], active: 'us-chi' }), ['us-lax', 'de-fra']);
  assert.deepEqual(dash.vpnChoices({ servers: ['a', 'b'], active: null }), ['a', 'b']);
  assert.deepEqual(dash.vpnChoices({ servers: ['a'], active: 'a' }), []);
  assert.deepEqual(dash.vpnChoices(null), []);
});

test('dash: after a switch the row shows the new server and exit IP at once', () => {
  const info = { servers: ['ca-van', 'us-chi'], active: 'ca-van', ip: '198.51.100.169' };
  assert.deepEqual(dash.vpnAfterSwitch(info, { ok: true, from: '198.51.100.169', to: '203.0.113.237', name: 'us-chi', note: '' }),
    { servers: ['ca-van', 'us-chi'], active: 'us-chi', ip: '203.0.113.237' });
  assert.deepEqual(dash.vpnAfterSwitch(info, { ok: true, unchanged: true, name: 'ca-van' }), info);
  // Where it went but not its IP: the old IP is not shown beside the new server.
  assert.deepEqual(dash.vpnAfterSwitch(info, { ok: true, name: 'us-chi' }), { ...info, active: 'us-chi', ip: null });
  // Anything but a success leaves the row as it was, until it refreshes.
  for (const answer of [null, { ok: false, error: 'x' }, { ok: false, unknown: true, error: 'x', status: null }]) {
    assert.equal(dash.vpnAfterSwitch(info, answer), info);
  }
  assert.deepEqual(dash.vpnAfterSwitch({ error: 'list not read' }, { ok: true, name: 'us-chi' }), { error: 'list not read' });
  assert.equal(dash.vpnAfterSwitch(null, { ok: true, name: 'us-chi' }), null);
});

test('dash: a poll that fails says why: an old page, or a console that is not answering', () => {
  assert.equal(dash.pollTrouble(403), 'This page is from an earlier run. Open the new link the console printed.');
  for (const status of [null, 500, 502]) assert.equal(dash.pollTrouble(status), 'The console is not answering. The states shown may be old.', String(status));
});

test('dash: a machine that is not reachable says why, and when it was last seen', () => {
  assert.equal(dash.notReachable(null, null), 'not reachable');
  assert.equal(dash.notReachable('The key file for Box could not be read.', null), 'not reachable: The key file for Box could not be read.');
  assert.equal(dash.notReachable('Connection to Box failed: timed out', '10:12'), 'not reachable: Connection to Box failed: timed out · last seen 10:12');
  assert.equal(dash.notReachable(null, '10:12'), 'not reachable · last seen 10:12');
});

test('dash: the card heading reads naturally for every total, the header text stays as it is', () => {
  const offline = ep('offline', { name: 'y', billing: false });
  assert.equal(dash.spendingHeading(spending([ep('paused'), offline])), 'spending now: unknown');
  assert.equal(spending([ep('paused'), offline]).text, 'endpoints: status unknown');
  assert.equal(dash.spendingHeading(spending([ep('running'), offline])), 'spending now: $11.00/h + unknown');
  assert.equal(dash.spendingHeading(spending([ep('running')])), 'spending now: $11.00/h');
  assert.equal(dash.spendingHeading(spending([ep('paused')])), 'spending now: endpoints idle');
});
