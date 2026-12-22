import test from 'node:test';
import assert from 'node:assert/strict';
import { audioConstraints, tuneSender, connectionPolicy, degradationFor, preferOpusStereo, withStartBitrate } from '../public/webrtc.js';

test('audio capture requests stereo 48 kHz with processing disabled', () => {
  assert.deepEqual(audioConstraints(), {
    channelCount: { ideal: 2 },
    sampleRate: { ideal: 48000 },
    sampleSize: { ideal: 16 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false
  });
});

test('tuneSender prioritizes motion and stable Opus audio', async () => {
  const changes = [];
  const video = { track: { kind: 'video', contentHint: '' }, getParameters: () => ({ encodings: [{}] }), setParameters: async p => changes.push(p) };
  const audio = { track: { kind: 'audio', contentHint: '' }, getParameters: () => ({ encodings: [{}] }), setParameters: async p => changes.push(p) };
  await tuneSender(video, { maxBitrate: 8_000_000, maxFramerate: 60 });
  await tuneSender(audio, {});
  assert.equal(video.track.contentHint, 'motion');
  assert.equal(audio.track.contentHint, 'music');
  assert.deepEqual(changes[0].encodings[0], { maxBitrate: 8_000_000, maxFramerate: 60, priority: 'high', networkPriority: 'high' });
  assert.deepEqual(changes[1].encodings[0], { maxBitrate: 192_000, priority: 'high', networkPriority: 'high' });
});

test('connection policy remains LAN-only with no public ICE servers', () => {
  assert.deepEqual(connectionPolicy(), { iceServers: [], bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
});

test('tuneSender keeps the Detail preset hint instead of forcing motion', async () => {
  const changes = [];
  const video = { track: { kind: 'video', contentHint: 'detail' }, getParameters: () => ({ encodings: [{}] }), setParameters: async p => changes.push(p) };
  await tuneSender(video, { maxBitrate: 8_000_000, maxFramerate: 30 });
  assert.equal(video.track.contentHint, 'detail');
  assert.equal(changes[0].degradationPreference, 'maintain-resolution');
  assert.equal(degradationFor('motion'), 'maintain-framerate');
  assert.equal(degradationFor(''), 'maintain-framerate');
});

const answer = () => ({ type: 'answer', sdp: [
  'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0 1',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63', 'a=mid:0', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1', 'a=rtpmap:63 red/48000/2', 'a=fmtp:63 111/111',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 35', 'a=mid:1', 'a=rtpmap:96 VP8/90000', 'a=rtcp-fb:96 nack pli', 'a=rtpmap:97 rtx/90000', 'a=fmtp:97 apt=96',
  'a=rtpmap:102 H264/90000', 'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f', 'a=rtpmap:103 rtx/90000', 'a=fmtp:103 apt=102', 'a=rtpmap:35 flexfec-03/90000', ''
].join('\r\n') });

test('a viewer answer starts the sender at the chosen bitrate instead of a slow ramp', () => {
  const boosted = withStartBitrate(answer(), 5_000_000);
  const lines = boosted.sdp.split('\r\n');
  assert.equal(boosted.type, 'answer');
  // Video plus headroom for 192 kbps audio, in kbps, on every real video codec.
  assert.ok(lines.includes('a=fmtp:96 x-google-start-bitrate=5256'));
  assert.ok(lines.includes('a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f;x-google-start-bitrate=5256'));
  // A codec without parameters gains its fmtp line directly after its rtpmap.
  assert.equal(lines[lines.indexOf('a=rtpmap:96 VP8/90000') + 1], 'a=fmtp:96 x-google-start-bitrate=5256');
  // Retransmission, FEC and audio payloads are left alone.
  assert.ok(lines.includes('a=fmtp:97 apt=96'));
  assert.ok(lines.includes('a=fmtp:111 minptime=10;useinbandfec=1'));
  assert.equal(lines.filter(line => line.includes('x-google-start-bitrate')).length, 2);
  assert.equal(lines.length, answer().sdp.split('\r\n').length + 1);
  // Applying it again, or with no usable bitrate, changes nothing.
  assert.equal(withStartBitrate(boosted, 5_000_000).sdp, boosted.sdp);
  assert.equal(withStartBitrate(answer(), 0).sdp, answer().sdp);
  assert.equal(withStartBitrate(answer(), NaN).sdp, answer().sdp);
  assert.equal(withStartBitrate(null, 5_000_000), null);
});

test('Opus stereo is requested once, merged into existing parameters', () => {
  const once = preferOpusStereo(answer());
  const line = once.sdp.split('\r\n').find(entry => entry.startsWith('a=fmtp:111 '));
  assert.equal(line, 'a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;usedtx=0;maxaveragebitrate=192000');
  assert.equal(preferOpusStereo(once).sdp, once.sdp);
  const bare = { type: 'answer', sdp: ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 109', 'a=rtpmap:109 opus/48000/2', ''].join('\r\n') };
  assert.ok(preferOpusStereo(bare).sdp.includes('a=rtpmap:109 opus/48000/2\r\na=fmtp:109 stereo=1;sprop-stereo=1;useinbandfec=1;usedtx=0;maxaveragebitrate=192000'));
  const videoOnly = { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\n' };
  assert.equal(preferOpusStereo(videoOnly), videoOnly);
});

test('codec order is a wish: a browser that refuses it negotiates its own', async () => {
  const { preferCodecs } = await import('../public/webrtc.js');
  const seen = [];
  assert.equal(preferCodecs({ setCodecPreferences: list => seen.push(list) }, ['a']), true);
  assert.deepEqual(seen, [['a']]);
  assert.equal(preferCodecs({ setCodecPreferences() { throw new Error('InvalidModificationError'); } }, ['a']), false);
  assert.equal(preferCodecs({}, ['a']), false);
  assert.equal(preferCodecs({ setCodecPreferences() { assert.fail('nothing to prefer'); } }, []), false);
});

test('the trials that reach Chromium are complete and well formed', async () => {
  const { fieldTrials, WEBRTC_TRIALS } = await import('../src/webrtc-trials.js');
  assert.match(fieldTrials(), /^([\w-]+\/[\w:.,-]+\/)+$/);
  assert.equal(WEBRTC_TRIALS['WebRTC-ForceSendPlayoutDelay'], 'min_ms:0,max_ms:0');
  const { readFile } = await import('node:fs/promises');
  const main = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.ok(main.indexOf("appendSwitch('force-fieldtrials', fieldTrials())") > 0);
  assert.ok(main.indexOf("appendSwitch('force-fieldtrials'") < main.indexOf('app.whenReady()'), 'set before Chromium starts');
});
