import test from 'node:test';
import assert from 'node:assert/strict';
import { EncoderGovernor, SenderHealth, codecFamily, rankCodecs, reliefSteps, withoutFamilies } from '../public/codecs.js';

const codec = (name, sdpFmtpLine) => ({ mimeType: `video/${name}`, ...(sdpFmtpLine ? { sdpFmtpLine } : {}) });
const chromium = [codec('VP8'), codec('rtx'), codec('H264', 'profile-level-id=42e01f'), codec('AV1'), codec('VP9', 'profile-id=0'), codec('H264', 'profile-level-id=640034'), codec('H265'), codec('red'), codec('ulpfec')];
const hardware = (...accepted) => async ({ video }) => ({ supported: true, smooth: true, powerEfficient: accepted.some(text => video.contentType.includes(text)) });
const names = list => list.map(entry => codecFamily(entry));

test('hardware encoders come first, and only the profile that really is hardware', async () => {
  const { codecs, hardware: found } = await rankCodecs(chromium, { fps: 60 }, hardware('H265', '640034'));
  assert.deepEqual(names(codecs).slice(0, 3), ['h265', 'h264', 'vp9']);
  assert.equal(codecs[1].sdpFmtpLine, 'profile-level-id=640034');
  assert.deepEqual(found, ['h265', 'h264']);
  // Retransmission and error correction stay in the offer, behind the codecs.
  assert.deepEqual(names(codecs).slice(-3), ['rtx', 'red', 'ulpfec']);
  assert.equal(codecs.length, chromium.length);
});

test('of several H.264 profiles the better one is offered first', async () => {
  const profiles = [codec('H264', 'packetization-mode=1;profile-level-id=42001f'), codec('H264', 'packetization-mode=1;profile-level-id=4d001f'), codec('H264', 'packetization-mode=1;profile-level-id=640034'), codec('H264', 'packetization-mode=0;profile-level-id=640034')];
  const { codecs } = await rankCodecs(profiles, {}, hardware('H264'));
  assert.deepEqual(codecs, [profiles[2], profiles[3], profiles[1], profiles[0]]);
});

test('without hardware the best software codec for the picture is used', async () => {
  assert.equal(names((await rankCodecs(chromium, { fps: 30 }, hardware())).codecs)[0], 'av1');
  assert.equal(names((await rankCodecs(chromium, { fps: 60, hint: 'detail' }, hardware())).codecs)[0], 'av1');
  assert.equal(names((await rankCodecs(chromium, { fps: 60, hint: 'motion' }, hardware())).codecs)[0], 'vp9');
  // HEVC without hardware produces no picture at all.
  const order = names((await rankCodecs(chromium, {}, hardware())).codecs);
  assert.equal(order.indexOf('h265'), order.indexOf('rtx') - 1);
});

test('a browser that cannot answer, or refuses a codec, still gets a usable order', async () => {
  const silent = await rankCodecs(chromium, {}, async () => { throw new TypeError('unknown content type'); });
  assert.equal(names(silent.codecs)[0], 'av1');
  const refused = await rankCodecs(chromium, {}, async ({ video }) => ({ supported: !video.contentType.includes('AV1'), smooth: true, powerEfficient: true }));
  assert.equal(names(refused.codecs)[0], 'h265');
  assert.ok(names(refused.codecs).indexOf('av1') > names(refused.codecs).indexOf('vp8'));
  assert.deepEqual((await rankCodecs([], {}, hardware())).codecs, []);
});

test('a failed codec is left out, unless nothing else remains', () => {
  assert.deepEqual(names(withoutFamilies(chromium, new Set(['h265', 'vp8']))).filter(name => name === 'h265' || name === 'vp8'), []);
  const only = [codec('VP8'), codec('rtx')];
  assert.equal(withoutFamilies(only, new Set(['vp8'])), only);
});

/** One second of statistics after another. */
function second(state, { encoded = 30, captured = 30, asked = 0, lost = 0, ...video } = {}) {
  state.encoded += encoded; state.captured += captured; state.asked += asked;
  return new Map([
    ['codec', { id: 'codec', type: 'codec', mimeType: 'video/H265' }],
    ['out', { id: 'out', type: 'outbound-rtp', kind: 'video', codecId: 'codec', framesEncoded: state.encoded, pliCount: state.asked, powerEfficientEncoder: true, ...video }],
    ['source', { id: 'source', type: 'media-source', kind: 'video', frames: state.captured }],
    ['remote', { id: 'remote', type: 'remote-inbound-rtp', kind: 'video', fractionLost: lost }]
  ]);
}
const watch = (count, options) => { const health = new SenderHealth(), state = { encoded: 0, captured: 0, asked: 0 }; let verdict = null; for (let n = 0; n < count; n++) verdict = health.observe(second(state, options)); return { verdict, health }; };

test('a working encoder is left alone, whatever the screen does', () => {
  assert.equal(watch(60).verdict, null);
  assert.equal(watch(60, { encoded: 0, captured: 0 }).verdict, null, 'a still screen');
  assert.equal(watch(60, { encoded: 0, qualityLimitationReason: 'bandwidth' }).verdict, null, 'paused for lack of bandwidth');
  assert.equal(watch(60, { asked: 1, lost: 0.2 }).verdict, null, 'keyframes requested because packets are lost');
  const { health } = watch(3);
  assert.equal(health.codec, 'h265');
  assert.equal(health.hardware, true);
});

test('an encoder that swallows frames and a viewer that cannot decode are recognised within seconds', () => {
  assert.equal(watch(3, { encoded: 0 }).verdict, null, 'not at the first hiccup');
  assert.equal(watch(6, { encoded: 0 }).verdict, 'stalled');
  assert.equal(watch(3, { asked: 2 }).verdict, null);
  assert.equal(watch(6, { asked: 2 }).verdict, 'refused');
  assert.equal(new SenderHealth().observe(undefined), null);
});

test('the time a frame spends in the encoder is measured per second, not over the whole share', () => {
  const health = new SenderHealth(), state = { encoded: 0, captured: 0, asked: 0 };
  health.observe(second(state, { totalEncodeTime: 0.3 }));
  health.observe(second(state, { totalEncodeTime: 0.6 }));
  assert.equal(Math.round(health.encodeMs), 10);
  health.observe(second(state, { totalEncodeTime: 12.6 }));
  assert.equal(Math.round(health.encodeMs), 400);
  health.observe(second(state, { encoded: 0, totalEncodeTime: 12.6 }));
  assert.equal(health.encodeMs, 0);
});

const feed = (governor, seconds, encodeMs) => { let changes = 0; for (let n = 0; n < seconds; n++) if (governor.observe(encodeMs)) changes++; return changes; };

test('an encoder that falls behind is relieved within two seconds, and gets the load back later', () => {
  const governor = new EncoderGovernor({ fps: 60, hint: 'motion' });
  assert.equal(feed(governor, 100, 16), 0, 'a healthy encoder is left alone');
  assert.equal(governor.observe(300), false, 'one slow second is not a trend');
  assert.equal(governor.observe(300), true);
  assert.deepEqual(governor.step, { fps: 30, scale: 1 });
  assert.equal(feed(governor, 19, 12), 0);
  assert.equal(governor.observe(12), true, 'twenty calm seconds');
  assert.deepEqual(governor.step, { fps: 60, scale: 1 });
  // It fails again at once: the next attempt waits twice as long.
  assert.equal(feed(governor, 2, 300), 1);
  assert.equal(feed(governor, 39, 12), 0);
  assert.equal(governor.observe(12), true);
  // Once a step up has held for two minutes, patience is back to normal.
  feed(governor, 130, 12); feed(governor, 2, 300);
  assert.equal(feed(governor, 20, 12), 1);
});

test('relief goes step by step, has an end, and ignores seconds in which nothing was encoded', () => {
  const governor = new EncoderGovernor({ fps: 60, hint: 'motion' });
  assert.equal(feed(governor, 50, 500), 3);
  assert.deepEqual(governor.step, { fps: 30, scale: 2 });
  assert.equal(feed(governor, 500, 0), 0);
  assert.equal(governor.level, 3);
});

test('text gives up frame rate before sharpness, motion the other way round once it is at 30 fps', () => {
  assert.deepEqual(reliefSteps({ fps: 30, hint: 'detail' })[1], { fps: 20, scale: 1 });
  assert.deepEqual(reliefSteps({ fps: 30, hint: 'motion' })[1], { fps: 30, scale: 1.5 });
  for (const fps of [30, 60]) for (const hint of ['motion', 'detail']) {
    const steps = reliefSteps({ fps, hint });
    assert.deepEqual(steps[0], { fps, scale: 1 });
    for (let n = 1; n < steps.length; n++) assert.ok(steps[n].fps / steps[n].scale ** 2 < steps[n - 1].fps / steps[n - 1].scale ** 2, 'every step is less work');
  }
});
