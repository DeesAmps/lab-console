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
  assert.deepEqual(spending([ep('paused'), small('scaledToZero'), ep('offline', { name: 'y', billing: false })]), { perHour: 0, unpriced: false, tone: 'idle', text: 'endpoints idle' });
  assert.deepEqual(spending([]), { perHour: 0, unpriced: false, tone: 'idle', text: 'endpoints idle' });
});
