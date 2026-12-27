import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../server.js';

const dataDir = mkdtempSync(path.join(tmpdir(), 'gift-log-'));
const auth = { authorization: `Basic ${Buffer.from('any:secret').toString('base64')}` };
const JSON_TYPE = { 'content-type': 'application/json' };
let server, base, sent;
let reply = {
  status: 200,
  body: { content: [{ type: 'text', text: 'Dear Carol' }], stop_reason: 'end_turn' },
};

const send = (method, url, body, headers = {}) =>
  fetch(base + url, {
    method,
    headers: { ...auth, ...(body ? JSON_TYPE : {}), ...headers },
    body: body && JSON.stringify(body),
  });

before(async () => {
  server = createApp({
    dataDir,
    password: 'secret',
    apiKey: 'test-key',
    fetchImpl: async (url, options) => {
      sent = { url, ...options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    },
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(dataDir, { recursive: true });
});

test('asks for the password everywhere', async () => {
  for (const url of ['/', '/app.js', '/api/gifts', '/api/config']) {
    assert.equal((await fetch(base + url)).status, 401);
  }
  const wrong = { authorization: `Basic ${Buffer.from('any:nope').toString('base64')}` };
  assert.equal((await fetch(`${base}/`, { headers: wrong })).status, 401);
  assert.equal((await send('GET', '/')).status, 200);
});

test('saves, edits, lists and deletes a gift', async () => {
  assert.equal(
    (await send('PUT', '/api/gifts/g1', { name: 'Carol', gift: 'Blanket' })).status,
    200,
  );
  assert.equal((await send('PATCH', '/api/gifts/g1', { note: 'Thank you' })).status, 200);
  assert.deepEqual(await (await send('GET', '/api/gifts')).json(), [
    { id: 'g1', data: { name: 'Carol', gift: 'Blanket', note: 'Thank you' } },
  ]);
  assert.equal((await send('DELETE', '/api/gifts/g1')).status, 200);
  assert.deepEqual(await (await send('GET', '/api/gifts')).json(), []);
  assert.equal((await send('PATCH', '/api/gifts/g1', { note: 'x' })).status, 404);
});

test('refuses unknown collections, bad ids and changes from other sites', async () => {
  assert.equal((await send('PUT', '/api/secrets/a', { a: 1 })).status, 404);
  assert.equal((await send('PUT', '/api/gifts/a.b', { a: 1 })).status, 404);
  const evil = { origin: 'https://evil.example' };
  assert.equal((await send('PUT', '/api/gifts/a', { a: 1 }, evil)).status, 403);
});

test('does not serve files outside the public folder', async () => {
  for (const url of ['/server.js', '/..%2fserver.js', '/photos/..%2f..%2fgift-log.db', '/.env']) {
    assert.equal((await send('GET', url)).status, 404);
  }
});

test('stores and removes photos, JPEG only', async () => {
  const upload = (body, type = 'image/jpeg') =>
    fetch(`${base}/api/photos`, {
      method: 'POST',
      headers: { ...auth, 'content-type': type },
      body,
    });
  const { id } = await (await upload(Buffer.from([0xff, 0xd8, 1, 2]))).json();
  assert.equal((await send('GET', `/photos/${id}`)).headers.get('content-type'), 'image/jpeg');
  await send('DELETE', `/api/photos/${id}`);
  assert.equal((await send('GET', `/photos/${id}`)).status, 404);
  assert.equal((await upload('<svg/>', 'image/svg+xml')).status, 415);
  assert.equal((await upload('not a photo')).status, 415);
});

test('passes prompts and photos to Claude and keeps the key on the server', async () => {
  const res = await send('POST', '/api/ask', { prompt: 'Hello', images: ['AAAA'] });
  assert.deepEqual(await res.json(), { text: 'Dear Carol' });
  assert.equal(sent.headers['x-api-key'], 'test-key');
  assert.deepEqual(
    sent.body.messages[0].content.map((c) => c.type),
    ['image', 'text'],
  );
  assert.equal((await (await send('GET', '/api/config')).text()).includes('test-key'), false);
});

test('reports Claude errors with a short code', async () => {
  const ok = reply;
  for (const [status, code] of [
    [401, 'bad_key'],
    [429, 'rate_limited'],
    [500, 'upstream_error'],
  ]) {
    reply = { status, body: {} };
    assert.equal((await (await send('POST', '/api/ask', { prompt: 'Hello' })).json()).code, code);
  }
  reply = ok;
});
