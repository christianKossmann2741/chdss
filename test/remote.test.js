import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayPublisher } from '../public/remote.js';

test('Internet publisher uses cloned tracks so disconnection cannot stop LAN capture', async () => {
  const published = [];
  let disconnected = false;
  const room = {
    remoteParticipants: new Map(), on() { return this; },
    async connect(_url, _token, options) { assert.equal(options.autoSubscribe, false); },
    async disconnect() { disconnected = true; },
    localParticipant: {
      async publishTrack(track, options) { published.push({ track, options }); },
      async unpublishTrack(track, stop) { assert.equal(stop, false); }
    }
  };
  let roomOptions;
  const sdk = { Room: class { constructor(options) { roomOptions = options; return room; } }, RoomEvent: {}, Track: { Source: { ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio' } } };
  const clone = { kind: 'video', stopped: false, stop() { this.stopped = true; } };
  const original = { kind: 'video', clone: () => clone, stop() { assert.fail('LAN capture must survive remote disconnect'); } };
  const publisher = new RelayPublisher(() => {}, async () => sdk);
  await publisher.connect({ url: 'wss://example.com/livekit', token: 'jwt' });
  await publisher.publish({ getTracks: () => [original] }, { bitrate: 8_000_000, fps: 60, hint: 'motion' });
  assert.equal(published[0].track, clone);
  assert.equal(published[0].options.source, 'screen_share');
  // LiveKit reads screenShareEncoding (not videoEncoding) for screen shares; without it the upload is
  // silently capped at its 2.5 Mbps / 15 fps default whatever quality the host chose.
  assert.deepEqual(published[0].options.screenShareEncoding, { maxBitrate: 8_000_000, maxFramerate: 60, priority: 'high' });
  assert.equal(published[0].options.degradationPreference, 'maintain-framerate');
  assert.equal(published[0].options.simulcast, false);
  // The upload stays warm with no viewers, so the first one does not meet a cold encoder.
  assert.equal(roomOptions.dynacast, false);
  await publisher.disconnect();
  assert.equal(disconnected, true);
  assert.equal(clone.stopped, true);
});

test('stop during an in-flight publish stops clones immediately and prevents late audio', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const published = [];
  const room = { remoteParticipants: new Map(), on() {}, async connect() {}, async disconnect() {}, localParticipant: {
    async publishTrack(track) { published.push(track); await pending; }, async unpublishTrack() {}
  } };
  const sdk = { Room: class { constructor() { return room; } }, RoomEvent: {}, Track: { Source: {} } };
  const clone = { kind: 'video', stopped: false, stop() { this.stopped = true; } };
  const publisher = new RelayPublisher(() => {}, async () => sdk);
  await publisher.connect({ url: 'wss://example.com', token: 'jwt' });
  const publication = publisher.publish({ getTracks: () => [{ clone: () => clone }, { clone: () => ({ kind: 'audio', stop() {} }) }] }, { bitrate: 1e6, fps: 30 });
  await new Promise(resolve => setImmediate(resolve));
  await publisher.unpublish();
  assert.equal(clone.stopped, true);
  release();
  await publication;
  assert.equal(published.length, 1);
});
