// The diagnostics build's reporting, end to end in a real browser: a studio page that is told it is
// the diagnostics build shares to a viewer, and everything it would write to the session log is
// collected. Synthetic capture; the native helper and the log file are covered elsewhere.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createShareServer } from '../src/server.js';

const observed = [];
const server = await createShareServer({ port: 0, token: 'diagnostics-smoke-viewer', hostToken: 'diagnostics-smoke-host', host: '127.0.0.1', reports: true, observe: (event, details) => observed.push([event, details]) });
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const failures = [];
try {
  const context = await browser.newContext({ viewport: { width: 1160, height: 950 } });
  const host = await context.newPage();
  host.on('pageerror', error => failures.push(error.message));
  await host.addInitScript(({ url }) => {
    let audioPort, timer, number = 0, captureId;
    window.sessionLog = [];
    window.chdss = {
      details: async () => ({ hostToken: 'diagnostics-smoke-host', version: '0.0.0-smoke', viewerUrls: [url + '/#diagnostics-smoke-viewer'], platform: 'win32', screenPermission: 'granted', diagnostics: 'C:\\Tools\\CHDSS-Logs\\CHDSS-session-smoke.log' }),
      log: async message => { window.sessionLog.push(String(message)); },
      sources: async () => [{ id: 'screen:0:0', name: 'Test display' }],
      selectSource: async () => {}, setSharing: async () => {}, copy: async () => {}, openPermissions: async () => {}, onCommand: () => {},
      onAudioFailure: () => () => {}, onAudioStatus: () => () => {},
      startAudio: async () => {
        captureId = `fixture-${++number}`;
        // Like the desktop bridge: audio has a port of its own.
        const { port1, port2 } = new MessageChannel(); audioPort = port1; audioPort.start();
        window.postMessage({ chdss: 'audio-port', captureId }, location.origin, [port2]);
        let phase = 0;
        timer = setInterval(() => {
          const pcm = new Float32Array(1920);
          for (let n = 0; n < 960; n++) { const value = Math.sin(phase++ * 2 * Math.PI * 440 / 48000) * 0.2; pcm[n * 2] = value; pcm[n * 2 + 1] = value; }
          audioPort.postMessage(new Uint8Array(pcm.buffer));
        }, 20);
        return { captureId, sampleRate: 48000, channels: 2, scope: 'display' };
      },
      stopAudio: async () => { clearInterval(timer); },
      createRelay: async () => { throw new Error('Not used'); }, endRelay: async () => {}
    };
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
      const ctx = canvas.getContext('2d'); let frame = 0;
      const draw = () => { ctx.fillStyle = '#101114'; ctx.fillRect(0, 0, 640, 360); ctx.fillStyle = '#a5a0ff'; ctx.fillRect(frame++ % 580, 90, 60, 180); };
      draw(); const drawing = setInterval(draw, 33);
      const stream = canvas.captureStream(30); const track = stream.getVideoTracks()[0];
      const stop = track.stop.bind(track); track.stop = () => { clearInterval(drawing); stop(); };
      return stream;
    };
  }, { url: server.localUrl });
  await host.goto(server.localUrl + '/host.html');
  await host.waitForFunction(() => !document.getElementById('shareButton').disabled);
  assert.match(await host.locator('#versionLabel').textContent(), /diagnostics build · session logged/);
  const viewer = await context.newPage();
  viewer.on('pageerror', error => failures.push(error.message));
  await viewer.goto(server.localUrl + '/#diagnostics-smoke-viewer');
  await host.click('#shareButton');
  await viewer.waitForFunction(() => document.getElementById('stream').videoWidth > 0);
  const log = () => host.evaluate(() => window.sessionLog);
  const has = pattern => async () => (await log()).some(line => pattern.test(line));
  const until = async (pattern, what) => {
    for (let n = 0; n < 250; n++) { if (await has(pattern)()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.fail(`the session log never showed ${what}:\n${(await log()).join('\n')}`);
  };
  // Two readings, so that rates and levels are measured over a full interval.
  await until(/^viewer \w+ reports: .*audioPackets \d+/, 'a viewer report with audio counters');
  await until(/^viewer \w+ \(connected\): video \d+x\d+ at \d+ fps, (?!0\.00)\d+\.\d+ Mbps/, 'a sending rate for the viewer');
  await host.click('#stopButton');
  await host.waitForFunction(() => !document.getElementById('shareButton').disabled);
  const lines = await log();
  const expect = (pattern, what) => assert.ok(lines.some(line => pattern.test(line)), `the session log shows ${what}:\n${lines.join('\n')}`);
  expect(/^studio ready: Mozilla/, 'the studio starting');
  expect(/^signalling connected$/, 'signalling');
  expect(/^viewer \w+: joined, waiting for a broadcast$/, 'the viewer joining');
  expect(/^starting: screen source, preset \w+, .* audio on$/, 'the chosen settings');
  expect(/^screen capture granted$/, 'the capture');
  expect(/^audio context running: 48000 Hz/, 'the audio clock');
  expect(/^share started: screen 640x360/, 'the share starting');
  expect(/^viewer \w+: connecting$/, 'the connection attempt');
  expect(/^viewer \w+: connection connected$/, 'the connection');
  expect(/^capture: video 640x360 at \d+ fps \(live\), audio track live, 1 viewer, sending /, 'the capture state');
  expect(/^audio path: clock running, \d\.\d\d s rendered in \d\.\d\d s; playback queue received \d\.\d\d s of audio, \d+ ms queued \(cushion \d+ ms\), \d+ dropouts, \d+ ms trimmed so far, loudest -1[34]\.\d dB; level meter -1[34]\.\d dB$/, 'the audio path with the level of the test tone');
  expect(/^viewer \w+ \(connected\): video .*; audio \d+ kbps in \d+ packets; audio source level -1[3-9]\.\d dB; viewer received (audio|video) with \d+\.\d% loss.*; path host to host over udp/, 'what is sent to the viewer');
  expect(/^viewer \w+ reports: connection connected, picture 640x360, .*audioLevel 0\.\d+.*muted (yes|no), volume \d+, paused no, page \w+, tracks .*audio:live.*browser Mozilla/, 'what the viewer receives');
  expect(/^share stopped: by the host$/, 'the share stopping');
  // Nothing that grants access may reach the log.
  assert.doesNotMatch(lines.join('\n'), /diagnostics-smoke-viewer|diagnostics-smoke-host/);
  assert.ok(observed.some(([event]) => event === 'viewer joined') && observed.some(([event]) => event === 'host connected'));
  assert.doesNotMatch(JSON.stringify(observed), /diagnostics-smoke-viewer|diagnostics-smoke-host/);
  assert.deepEqual(failures, []);
  console.log(lines.map(line => `  ${line}`).join('\n'));
  console.log(JSON.stringify({ ok: true, verification: 'diagnostics reporting: studio and viewer pages in Chromium, synthetic capture', lines: lines.length, nativeOSCaptureVerified: false }));
} finally { await browser.close(); await server.close(); }
