import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cookieValue, fromThisPage, hasSession, localHost, newSecret, sameSecret } from '../lib/auth.js';
import { checkConfig, expandHome } from '../lib/config.js';
import { Endpoint } from '../lib/endpoint.js';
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
  assert.deepEqual(status, { name: 'model', state: 'running', message: 'Endpoint is ready', billing: true, pricePerHour: 2.5 });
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
