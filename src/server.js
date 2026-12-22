import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, extname, join, normalize } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const send = (socket, message) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
const sameToken = (actual, expected) => {
  const a = Buffer.from(String(actual ?? ''));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
};

function staticPath(pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const clean = normalize(requested);
  if (clean.startsWith('..') || clean.includes('\0')) return null;
  return join(publicDir, clean);
}

const files = new Map();
/** A static file from memory, read again only when it changed on disk. */
async function load(path) {
  const found = await stat(path);
  if (!found.isFile()) throw Object.assign(new Error('Not a file'), { code: 'ENOENT' });
  const { mtimeMs, size } = found;
  const known = files.get(path);
  if (known && known.mtimeMs === mtimeMs && known.size === size) return known;
  const body = await readFile(path);
  const file = { body, mtimeMs, size, etag: `"${createHash('sha256').update(body).digest('base64url')}"` };
  files.set(path, file);
  return file;
}

/**
 * `observe(event, details)` is told who connects and leaves (never a token), for the diagnostics build's
 * session log. With `reports`, viewers are asked for their own playback statistics, which are passed to
 * the host and nowhere else; without it such messages are refused like any unknown message.
 */
export async function createShareServer({ port = 41730, token, hostToken = randomBytes(32).toString('base64url'), host, reports = false, observe = () => {} }) {
  if (!token) throw new Error('A pairing token is required');
  const notify = (event, details = {}) => { try { observe(event, details); } catch { /* An observer must never disturb signalling. */ } };
  let broadcaster = null;
  const viewers = new Map();
  const peers = new Map();

  const server = http.createServer(async (request, response) => {
    let url;
    let pathname;
    try {
      url = new URL(request.url, 'http://localhost');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      response.writeHead(400).end('Invalid URL');
      return;
    }
    if (pathname === '/api/info') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ mode: 'lan' }));
      return;
    }
    if (url.pathname === '/health') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ ok: true, broadcaster: broadcaster?.readyState === WebSocket.OPEN, viewers: viewers.size }));
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' });
      response.end();
      return;
    }
    const path = staticPath(pathname);
    if (!path) {
      response.writeHead(403);
      response.end('Forbidden');
      return;
    }
    try {
      const { body, etag } = await load(path);
      const page = extname(path) === '.html';
      if (!page && request.headers['if-none-match'] === etag) { response.writeHead(304, { 'cache-control': 'no-cache', etag }).end(); return; }
      response.writeHead(200, {
        'content-type': types[extname(path)] ?? 'application/octet-stream',
        'content-length': body.length,
        // Browsers keep scripts and fonts but ask every time: after an update of CHDSS a page must
        // never run with the scripts of the version before.
        ...(page ? { 'cache-control': 'no-store' } : { 'cache-control': 'no-cache', etag }),
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500);
      response.end(error.code === 'ENOENT' ? 'Not found' : 'Server error');
    }
  });

  const wss = new WebSocketServer({ server, path: '/signal', maxPayload: 64 * 1024 });
  wss.on('connection', (socket, request) => {
    socket.on('error', () => socket.terminate());
    const origin = request.headers.origin;
    let sameOrigin = !origin;
    try { if (origin) sameOrigin = new URL(origin).host === request.headers.host; } catch { /* Invalid origins fail closed. */ }
    const address = request.socket.remoteAddress;
    if (!sameOrigin || wss.clients.size > 64) { notify('connection refused', { address, reason: sameOrigin ? 'too many connections' : 'foreign origin' }); socket.close(1008, 'Connection refused'); return; }
    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });
    let role = null;
    let viewerId = null;
    const deadline = setTimeout(() => { if (!role) socket.close(1008, 'Authentication required'); }, 5000);
    deadline.unref();
    let windowStart = Date.now();
    let messageCount = 0;
    let lastReport = 0;

    socket.on('message', raw => {
      if (Date.now() - windowStart > 1000) { windowStart = Date.now(); messageCount = 0; }
      if (++messageCount > 100) { notify('rate limited', { address, role, viewerId }); socket.close(1008, 'Rate limited'); return; }
      let message;
      try { message = JSON.parse(raw.toString()); } catch {
        send(socket, { type: 'error', code: 'bad-message', message: 'Invalid JSON' });
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        send(socket, { type: 'error', code: 'bad-message', message: 'Invalid message' });
        return;
      }
      if (!role) {
        const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
        if (message.type !== 'hello' || !['host', 'viewer'].includes(message.role) || (message.role === 'host' && !local) || !sameToken(message.token, message.role === 'host' ? hostToken : token)) {
          send(socket, { type: 'error', code: 'unauthorized', message: 'Invalid pairing code' });
          socket.close(1008, 'Unauthorized');
          notify('unauthorized', { address });
          return;
        }
        clearTimeout(deadline);
        role = message.role;
        if (role === 'host') {
          if (broadcaster && broadcaster !== socket) broadcaster.close(1012, 'Host replaced');
          broadcaster = socket;
          send(socket, { type: 'ready', role: 'host' });
          notify('host connected', { viewers: viewers.size });
          for (const id of viewers.keys()) send(socket, { type: 'viewer-joined', viewerId: id });
        } else {
          viewerId = randomUUID();
          viewers.set(viewerId, socket);
          peers.set(socket, viewerId);
          send(socket, { type: 'ready', role: 'viewer', id: viewerId, ...(reports ? { reports: true } : {}) });
          notify('viewer joined', { viewerId, address, viewers: viewers.size });
          if (broadcaster) send(broadcaster, { type: 'viewer-joined', viewerId });
        }
        return;
      }
      if (role === 'host' && message.type === 'stream-stopped') {
        for (const viewer of viewers.values()) send(viewer, { type: 'host-left' });
        return;
      }
      if (reports && role === 'viewer' && message.type === 'report') {
        // At most one small report every two seconds per viewer; anything else is dropped silently.
        const now = Date.now();
        if (now - lastReport >= 2000 && raw.length <= 2048 && broadcaster && message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)) {
          lastReport = now;
          send(broadcaster, { type: 'viewer-report', viewerId, payload: message.payload });
        }
        return;
      }
      if (message.type !== 'signal' || typeof message.payload !== 'object' || message.payload === null) {
        send(socket, { type: 'error', code: 'bad-message', message: 'Unsupported message' });
        return;
      }
      if (role === 'host') {
        const target = viewers.get(String(message.viewerId));
        if (target) send(target, { type: 'signal', payload: message.payload });
      } else if (broadcaster) {
        send(broadcaster, { type: 'signal', viewerId, payload: message.payload });
      }
    });

    socket.on('close', () => {
      clearTimeout(deadline);
      if (socket === broadcaster) {
        broadcaster = null;
        notify('host disconnected', { viewers: viewers.size });
        for (const viewer of viewers.values()) send(viewer, { type: 'host-left' });
      }
      const id = peers.get(socket);
      if (id) {
        peers.delete(socket);
        viewers.delete(id);
        notify('viewer left', { viewerId: id, address, viewers: viewers.size });
        if (broadcaster) send(broadcaster, { type: 'viewer-left', viewerId: id });
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) { notify('connection timed out', { viewerId: peers.get(socket) }); socket.terminate(); continue; }
      socket.isAlive = false;
      socket.ping();
    }
  }, 15_000);
  heartbeat.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  return {
    port: actualPort,
    localUrl: `http://127.0.0.1:${actualPort}`,
    wsUrl: `ws://127.0.0.1:${actualPort}/signal`,
    close: () => new Promise(resolve => {
      clearInterval(heartbeat);
      for (const socket of wss.clients) socket.terminate();
      wss.close(() => server.close(resolve));
    })
  };
}
