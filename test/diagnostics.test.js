import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFlowMeter, decibels, diagnosticsEnabled, maskAddress, sessionLogDirectories, shortId } from '../src/diagnostics.js';
import { describeReport, summarizeSender } from '../public/diagnose.js';

const read = name => readFile(new URL(`../${name}`, import.meta.url), 'utf8');

test('only the diagnostics build, or an explicit request, turns session logging on', () => {
  assert.equal(diagnosticsEnabled({ env: {}, manifest: { version: '3.0.6' } }), false);
  assert.equal(diagnosticsEnabled({ env: {}, manifest: { chdssBuild: 'diagnostics' } }), true);
  assert.equal(diagnosticsEnabled({ env: { CHDSS_DIAGNOSTICS: '1' }, manifest: {} }), true);
  assert.equal(diagnosticsEnabled({ env: { CHDSS_DIAGNOSTICS: '0' }, manifest: { chdssBuild: 'diagnostics' } }), false);
  assert.equal(diagnosticsEnabled({ env: {}, manifest: null }), false);
  // The source tree is the regular build.
  assert.equal(diagnosticsEnabled({ env: {} }), false);
});

test('session logs are saved beside the portable executable first', () => {
  assert.deepEqual(sessionLogDirectories({ env: { PORTABLE_EXECUTABLE_DIR: join('D:', 'Tools') }, appLogs: join('C:', 'logs') }), [join('D:', 'Tools', 'CHDSS-Logs'), join('C:', 'logs', 'sessions')]);
  assert.deepEqual(sessionLogDirectories({ env: {}, appLogs: join('C:', 'logs') }), [join('C:', 'logs', 'sessions')]);
  assert.equal(sessionLogDirectories({ env: { CHDSS_LOG_DIR: 'elsewhere', PORTABLE_EXECUTABLE_DIR: 'x' }, appLogs: 'y' })[0], 'elsewhere');
});

test('the audio flow meter says whether the helper delivers sound, silence or nothing', () => {
  let time = 0;
  const meter = createFlowMeter(() => time);
  const packet = level => { const samples = new Float32Array(1920).fill(level); return new Uint8Array(samples.buffer); };
  for (let n = 0; n < 250; n++) { time += 20; meter.packet(packet(n === 100 ? 0.5 : 0.1)); }
  meter.held();
  assert.equal(meter.summary(), 'audio from helper, last 5.0 s: 250 packets (5.00 s of audio), peak -6.0 dB, longest wait 20 ms, 1 not forwarded (studio window busy)');
  time += 5000;
  assert.equal(meter.summary(), 'audio from helper, last 5.0 s: NOTHING ARRIVED');
  time += 40; meter.packet(packet(0));
  time += 4960;
  assert.match(meter.summary(), /1 packets \(0\.02 s of audio\), peak -inf dB/);
  // A view into a larger buffer at an odd offset is still measured.
  const odd = new Uint8Array(new Float32Array(1921).fill(1).buffer, 2, 7680);
  assert.doesNotThrow(() => meter.packet(odd));
  assert.equal(decibels(1), '0.0 dB');
  assert.equal(shortId('3f9c2b7e-1d4a-4c6b'), '3f9c2b');
  assert.equal(shortId(undefined), 'unknown');
});

test('addresses in the log keep the local network and drop what identifies a device on the Internet', () => {
  assert.equal(maskAddress('192.168.0.3'), '192.168.0.3');
  assert.equal(maskAddress('::ffff:192.168.0.17'), '192.168.0.17');
  assert.equal(maskAddress('::1'), '::1');
  assert.equal(maskAddress('fe80::1c2a:3b4c:5d6e:7f80'), 'fe80::1c2a:3b4c:5d6e:7f80');
  assert.equal(maskAddress('2804:14d:4c5b:823d:8e5:e88b:df78:aec5'), '2804:14d:… (IPv6)');
  assert.equal(maskAddress(undefined), '');
});

test('connection statistics become one readable line with rates since the last reading', () => {
  const stats = (bytes, frames, energy, duration) => new Map(Object.entries({
    codec: { id: 'codec', type: 'codec', mimeType: 'video/VP8' },
    video: { id: 'video', type: 'outbound-rtp', kind: 'video', codecId: 'codec', bytesSent: bytes, framesEncoded: frames, framesPerSecond: 60, frameWidth: 1920, frameHeight: 1080, targetBitrate: 8_000_000, qualityLimitationReason: 'none', encoderImplementation: 'libvpx', nackCount: 2, pliCount: 0 },
    audio: { id: 'audio', type: 'outbound-rtp', kind: 'audio', bytesSent: bytes / 40, packetsSent: frames },
    source: { id: 'source', type: 'media-source', kind: 'audio', totalAudioEnergy: energy, totalSamplesDuration: duration },
    remote: { id: 'remote', type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0.015, roundTripTime: 0.004 },
    local: { id: 'local', type: 'local-candidate', candidateType: 'host', protocol: 'udp' },
    far: { id: 'far', type: 'remote-candidate', candidateType: 'host' },
    pair: { id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'local', remoteCandidateId: 'far', availableOutgoingBitrate: 9_500_000 },
    // A second pair that also succeeded is not the path in use.
    spare: { id: 'spare', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'local', remoteCandidateId: 'far' },
    transport: { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' }
  }));
  const first = summarizeSender(stats(1_000_000, 100, 1, 10));
  assert.match(first.text, /video 1920x1080 at 60 fps, 0\.00 Mbps \(target 8\.00 Mbps\), VP8 by libvpx/);
  assert.match(first.text, /\[first reading: rates and counts start with the next one\]$/);
  const second = summarizeSender(stats(6_000_000, 400, 1.3125, 15), first.state, 5);
  assert.match(second.text, /video 1920x1080 at 60 fps, 8\.00 Mbps \(target 8\.00 Mbps\), VP8 by libvpx, quality limited by none, 300 frames encoded, 0 resend requests, 0 keyframe requests/);
  assert.match(second.text, /audio 200 kbps in 300 packets/);
  assert.match(second.text, /audio source level -12\.0 dB/);
  assert.match(second.text, /viewer received audio with 1\.5% loss, round trip 4 ms/);
  assert.match(second.text, /path host to host over udp, 9\.50 Mbps available$/);
  // An audio track that stops producing samples is called out; silence is a level, not an error.
  assert.match(summarizeSender(stats(6_000_000, 400, 1.3125, 15), second.state, 5).text, /audio source DELIVERED NO SAMPLES/);
  assert.match(summarizeSender(stats(6_000_000, 400, 1.3125, 20), second.state, 5).text, /audio source level -inf dB/);
  assert.equal(summarizeSender(undefined).text, '');
});

test('a viewer report only reaches the log as short plain values', () => {
  assert.equal(describeReport({ connection: 'connected', fps: 60, muted: true, paused: false }), 'connection connected, fps 60, muted yes, paused no');
  assert.equal(describeReport({ 'bad key': 1, nested: { a: 1 }, list: [1], browser: 'x'.repeat(500), text: 'line\nbreaké' }), `browser ${'x'.repeat(160)}, text line?break?`);
  for (const junk of [null, 'text', 7, [1, 2]]) assert.equal(describeReport(junk), 'nothing readable');
});

test('the diagnostics build is wired from the helper to the session log', async () => {
  const [main, host, viewer, helper, preload] = await Promise.all([read('src/main.js'), read('public/host.js'), read('public/viewer.js'), read('native/windows/main.cpp'), read('src/preload.cjs')]);
  assert.match(main, /createSessionLog\(\(\) => sessionLogDirectories\(/);
  assert.match(main, /helperArguments: diagnostics && process\.platform === 'win32' \? \['--diagnostics'\] : \[\]/);
  assert.match(main, /nativeAudio\.on\('trace'/);
  assert.match(main, /reports: diagnostics/);
  assert.match(main, /diagnostics: sessionLog \?/);
  // Requests that carry a key, a password or an invitation are logged by name only.
  assert.match(main, /describedRequests = new Set\(\['chdss:select-source', 'chdss:audio-start', 'chdss:sharing'\]\)/);
  assert.doesNotMatch(main, /trace\([^\n]*(?:hostToken|\btoken\b|password|key\))/);
  assert.match(host, /diagnosing = Boolean\(details\.diagnostics\)/);
  assert.match(host, /function diag\(message\) \{ if \(diagnosing\) note\(message\); \}/);
  assert.match(host, /viewer-report/);
  assert.match(viewer, /reporting = message\.reports === true/);
  assert.match(viewer, /type: 'report'/);
  assert.match(helper, /--diagnostics/);
  assert.match(helper, /\{\\"type\\":\\"log\\"/);
  assert.match(helper, /if \(!diagnostics\) return;/);
  assert.match(preload, /slice\(0, 2000\)/);
});
