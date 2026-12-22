import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer as createTcpServer } from 'node:net';
import { createShareServer } from '../src/server.js';

const openSocket = (url) => new Promise((resolve, reject) => {
  const socket = new WebSocket(url);
  socket.once('open', () => resolve(socket));
  socket.once('error', reject);
});

const nextMessage = (socket) => new Promise((resolve, reject) => {
  socket.once('message', data => resolve(JSON.parse(data.toString())));
  socket.once('error', reject);
});

test('server serves viewer without leaking the token and reports health', async (t) => {
  const share = await createShareServer({ port: 0, token: 'top-secret-token', host: '127.0.0.1' });
  t.after(() => share.close());
  const root = await fetch(`${share.localUrl}/`);
  const html = await root.text();
  assert.equal(root.status, 200);
  assert.match(html, /Christian's Handy Dandy Screen Share/);
  assert.doesNotMatch(html, /top-secret-token/);
  const health = await fetch(`${share.localUrl}/health`).then(r => r.json());
  assert.deepEqual(health, { ok: true, broadcaster: false, viewers: 0 });
});

test('default listener serves both IPv4 and IPv6 invitations when IPv6 is available', async t => {
  const probe = createTcpServer();
  try {
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '::1', resolve); });
    await new Promise(resolve => probe.close(resolve));
  } catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) { t.skip('IPv6 unavailable on this host'); return; }
    throw error;
  }
  const share = await createShareServer({ port: 0, token: 'viewer-secret' });
  t.after(() => share.close());
  assert.equal((await fetch(`${share.localUrl}/health`)).status, 200);
  assert.equal((await fetch(`http://[::1]:${share.port}/health`)).status, 200);
});

test('signaling rejects a wrong pairing token', async (t) => {
  const share = await createShareServer({ port: 0, token: 'right-token', host: '127.0.0.1' });
  t.after(() => share.close());
  const socket = await openSocket(share.wsUrl);
  socket.send(JSON.stringify({ type: 'hello', role: 'viewer', token: 'wrong-token' }));
  const message = await nextMessage(socket);
  assert.deepEqual(message, { type: 'error', code: 'unauthorized', message: 'Invalid pairing code' });
  await new Promise(resolve => socket.once('close', resolve));
});

test('signaling routes viewer offer, answer, ICE, and disconnect lifecycle', async (t) => {
  const share = await createShareServer({ port: 0, token: 'right-token', hostToken: 'host-secret', host: '127.0.0.1' });
  t.after(() => share.close());
  const host = await openSocket(share.wsUrl);
  host.send(JSON.stringify({ type: 'hello', role: 'host', token: 'host-secret' }));
  assert.deepEqual(await nextMessage(host), { type: 'ready', role: 'host' });

  const viewer = await openSocket(share.wsUrl);
  viewer.send(JSON.stringify({ type: 'hello', role: 'viewer', token: 'right-token' }));
  const viewerReady = await nextMessage(viewer);
  assert.equal(viewerReady.type, 'ready');
  assert.equal(viewerReady.role, 'viewer');
  assert.match(viewerReady.id, /^[a-f0-9-]+$/);
  assert.deepEqual(await nextMessage(host), { type: 'viewer-joined', viewerId: viewerReady.id });

  host.send(JSON.stringify({ type: 'signal', viewerId: viewerReady.id, payload: { description: { type: 'offer', sdp: 'offer-sdp' } } }));
  assert.deepEqual(await nextMessage(viewer), { type: 'signal', payload: { description: { type: 'offer', sdp: 'offer-sdp' } } });
  viewer.send(JSON.stringify({ type: 'signal', payload: { description: { type: 'answer', sdp: 'answer-sdp' } } }));
  assert.deepEqual(await nextMessage(host), { type: 'signal', viewerId: viewerReady.id, payload: { description: { type: 'answer', sdp: 'answer-sdp' } } });

  viewer.close();
  assert.deepEqual(await nextMessage(host), { type: 'viewer-left', viewerId: viewerReady.id });
  host.close();
});

test('a viewer invitation cannot impersonate the broadcaster', async t => {
  const share = await createShareServer({ port: 0, token: 'viewer-secret', host: '127.0.0.1' });
  t.after(() => share.close());
  const socket = await openSocket(share.wsUrl);
  socket.send(JSON.stringify({ type: 'hello', role: 'host', token: 'viewer-secret' }));
  assert.equal((await nextMessage(socket)).code, 'unauthorized');
});

test('malformed URLs and null signaling do not crash the LAN server', async t => {
  const share = await createShareServer({ port: 0, token: 'viewer-secret', host: '127.0.0.1' });
  t.after(() => share.close());
  assert.equal((await fetch(`${share.localUrl}/%ZZ`)).status, 400);
  const socket = await openSocket(share.wsUrl);
  socket.send('null');
  assert.equal((await nextMessage(socket)).code, 'bad-message');
  assert.equal((await fetch(`${share.localUrl}/health`)).status, 200);
});

test('signaling rejects oversized and unexpected messages', async (t) => {
  const share = await createShareServer({ port: 0, token: 'right-token', host: '127.0.0.1' });
  t.after(() => share.close());
  const socket = await openSocket(share.wsUrl);
  socket.send(JSON.stringify({ type: 'hello', role: 'viewer', token: 'right-token' }));
  await nextMessage(socket);
  socket.send(JSON.stringify({ type: 'admin-now-please' }));
  assert.deepEqual(await nextMessage(socket), { type: 'error', code: 'bad-message', message: 'Unsupported message' });
});

test('viewer reports reach only the host, only in the diagnostics build, and connections are observed without tokens', async t => {
  const seen = [];
  const share = await createShareServer({ port: 0, token: 'right-token', hostToken: 'host-secret', host: '127.0.0.1', reports: true, observe: (event, details) => seen.push([event, details]) });
  t.after(() => share.close());
  const host = await openSocket(share.wsUrl);
  host.send(JSON.stringify({ type: 'hello', role: 'host', token: 'host-secret' }));
  assert.deepEqual(await nextMessage(host), { type: 'ready', role: 'host' });
  const viewer = await openSocket(share.wsUrl);
  viewer.send(JSON.stringify({ type: 'hello', role: 'viewer', token: 'right-token' }));
  const ready = await nextMessage(viewer);
  assert.equal(ready.reports, true);
  assert.deepEqual(await nextMessage(host), { type: 'viewer-joined', viewerId: ready.id });

  viewer.send(JSON.stringify({ type: 'report', payload: { fps: 60, muted: false } }));
  assert.deepEqual(await nextMessage(host), { type: 'viewer-report', viewerId: ready.id, payload: { fps: 60, muted: false } });
  // A second report inside two seconds, an oversized one and a malformed one are dropped; signalling still works.
  viewer.send(JSON.stringify({ type: 'report', payload: { fps: 59 } }));
  viewer.send(JSON.stringify({ type: 'report', payload: { text: 'x'.repeat(4000) } }));
  viewer.send(JSON.stringify({ type: 'report', payload: [1, 2, 3] }));
  viewer.send(JSON.stringify({ type: 'signal', payload: { candidate: 'after-reports' } }));
  assert.deepEqual(await nextMessage(host), { type: 'signal', viewerId: ready.id, payload: { candidate: 'after-reports' } });
  // A host cannot be made to relay a "report" to itself, and viewers never receive one.
  host.send(JSON.stringify({ type: 'report', payload: { fps: 1 } }));
  assert.equal((await nextMessage(host)).code, 'bad-message');

  viewer.close();
  assert.deepEqual(await nextMessage(host), { type: 'viewer-left', viewerId: ready.id });
  host.close();
  const events = seen.map(([event]) => event);
  assert.deepEqual(events.slice(0, 3), ['host connected', 'viewer joined', 'viewer left']);
  assert.equal(seen[1][1].viewerId, ready.id);
  assert.match(String(seen[1][1].address), /127\.0\.0\.1/);
  assert.doesNotMatch(JSON.stringify(seen), /right-token|host-secret/);
});

test('the regular build neither asks for viewer reports nor accepts them', async t => {
  const share = await createShareServer({ port: 0, token: 'right-token', hostToken: 'host-secret', host: '127.0.0.1', observe: () => { throw new Error('an observer must not break signalling'); } });
  t.after(() => share.close());
  const viewer = await openSocket(share.wsUrl);
  viewer.send(JSON.stringify({ type: 'hello', role: 'viewer', token: 'right-token' }));
  const ready = await nextMessage(viewer);
  assert.deepEqual(Object.keys(ready).sort(), ['id', 'role', 'type']);
  viewer.send(JSON.stringify({ type: 'report', payload: { fps: 60 } }));
  assert.equal((await nextMessage(viewer)).code, 'bad-message');
  viewer.close();
});

test('scripts are kept by the browser but confirmed on every visit; pages are never kept', async t => {
  const share = await createShareServer({ port: 0, token: 'viewer-secret', host: '127.0.0.1' });
  t.after(() => share.close());
  const script = await fetch(`${share.localUrl}/viewer.js`);
  assert.equal(script.headers.get('cache-control'), 'no-cache');
  const etag = script.headers.get('etag');
  assert.equal(Number(script.headers.get('content-length')), (await script.arrayBuffer()).byteLength);
  const again = await fetch(`${share.localUrl}/viewer.js`, { headers: { 'if-none-match': etag } });
  assert.equal(again.status, 304);
  assert.equal((await fetch(`${share.localUrl}/viewer.js`, { headers: { 'if-none-match': '"older version"' } })).status, 200);
  const page = await fetch(`${share.localUrl}/`);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('etag'), null);
  assert.equal((await fetch(`${share.localUrl}/vendor`)).status, 404, 'a folder is not a file');
});
