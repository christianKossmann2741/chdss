import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createShareServer } from '../src/server.js';
import { mkdir } from 'node:fs/promises';

const server = await createShareServer({ port: 0, token: 'filtered-smoke-viewer', hostToken: 'filtered-smoke-host', host: '127.0.0.1' });
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const shots = process.env.CHDSS_SCREENSHOTS ?? '/tmp/chdss-2.1-filtered';
await mkdir(shots, { recursive: true });
const failures = [];
try {
  const context = await browser.newContext({ viewport: { width: 1160, height: 950 } });
  const host = await context.newPage();
  host.on('pageerror', error => failures.push(error.message));
  await host.addInitScript(({ url }) => {
    let audioPort, failureCallback, statusCallback, timer, number = 0, captureId;
    window.nativeFixture = { deny: false, fail: () => failureCallback?.({ captureId, message: 'Native filtering revoked' }), status: state => statusCallback?.({ captureId, state, message: '' }) };
    window.chdss = {
      details: async () => ({ hostToken: 'filtered-smoke-host', viewerUrls: [url + '/#filtered-smoke-viewer'], platform: 'darwin', screenPermission: 'granted' }),
      sources: async () => [{ id: 'screen:0:0', name: 'Test display' }, { id: 'window:123:0', name: 'Test application' }],
      selectSource: async () => {}, setSharing: async () => {}, copy: async () => {}, openPermissions: async () => {}, onCommand: () => {},
      onAudioFailure: callback => { failureCallback = callback; return () => { failureCallback = null; }; },
      onAudioStatus: callback => { statusCallback = callback; return () => { statusCallback = null; }; },
      startAudio: async source => {
        if (window.nativeFixture.deny) throw new Error('Native filtering denied; no unfiltered fallback');
        captureId = `fixture-${++number}`;
        // Like the desktop bridge: audio has a port of its own.
        const { port1, port2 } = new MessageChannel(); audioPort = port1; audioPort.start();
        window.postMessage({ chdss: 'audio-port', captureId }, location.origin, [port2]);
        let phase = 0;
        timer = setInterval(() => {
          const pcm = new Float32Array(1920);
          for (let n = 0; n < 960; n++) {
            const value = Math.sin(phase++ * 2 * Math.PI * 440 / 48000) * 0.2;
            pcm[n * 2] = value; pcm[n * 2 + 1] = value;
          }
          audioPort.postMessage(new Uint8Array(pcm.buffer));
        }, 20);
        return { captureId, sampleRate: 48000, channels: 2, scope: source.startsWith('window:') ? 'application' : 'display' };
      },
      stopAudio: async () => { clearInterval(timer); },
      createRelay: async () => { throw new Error('Not used'); }, endRelay: async () => {}
    };
    navigator.mediaDevices.getDisplayMedia = async options => {
      if (options.audio !== false) throw new Error('Unfiltered display audio was requested');
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
      const ctx = canvas.getContext('2d'); let frame = 0;
      const draw = () => { ctx.fillStyle = '#101114'; ctx.fillRect(0, 0, 640, 360); ctx.fillStyle = '#a5a0ff'; ctx.fillRect(frame++ % 580, 90, 60, 180); };
      draw(); const timer = setInterval(draw, 33);
      const stream = canvas.captureStream(30); const track = stream.getVideoTracks()[0];
      const stop = track.stop.bind(track); track.stop = () => { clearInterval(timer); stop(); };
      return stream;
    };
  }, { url: server.localUrl });
  // Record peer connections so the negotiated descriptions can be inspected.
  await context.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    window.peerConnections = [];
    window.RTCPeerConnection = function (...args) { const peer = new Native(...args); window.peerConnections.push(peer); return peer; };
    window.RTCPeerConnection.prototype = Native.prototype;
  });
  await host.goto(server.localUrl + '/host.html');
  await host.waitForFunction(() => !document.getElementById('shareButton').disabled);
  await host.screenshot({ path: shots + '/studio-filtered.png', fullPage: true });
  const viewer = await context.newPage();
  viewer.on('pageerror', error => failures.push(error.message));
  await viewer.goto(server.localUrl + '/#filtered-smoke-viewer');
  const level = () => viewer.evaluate(async () => {
    const context = new AudioContext(); await context.resume();
    const stream = document.getElementById('stream').srcObject;
    const input = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    const analyser = context.createAnalyser(); analyser.fftSize = 512; input.connect(analyser);
    const samples = new Float32Array(512); let peak = 0;
    for (let n = 0; n < 25 && peak < 0.02; n++) {
      await new Promise(resolve => setTimeout(resolve, 100)); analyser.getFloatTimeDomainData(samples);
      peak = Math.max(...samples.map(Math.abs));
    }
    await context.close(); return peak;
  });
  await host.click('#shareButton');
  await viewer.waitForFunction(() => document.getElementById('stream').videoWidth > 0);
  const displayPeak = await level();
  assert.ok(displayPeak > 0.02, `PCM must reach decoded viewer audio, peak=${displayPeak}`);
  assert.match(await host.locator('#audioStatus').textContent(), /Discord excluded/);
  // A viewer must open at the chosen quality instead of ramping up from ~300 kbps, and Opus must be
  // negotiated as stereo by the receiver (otherwise the host's encoder downmixes to mono).
  const bitrate = await host.evaluate(() => Number(document.getElementById('bitrate').value));
  const hostRemote = await host.evaluate(() => window.peerConnections.at(-1).remoteDescription.sdp);
  assert.ok(hostRemote.includes(`x-google-start-bitrate=${Math.round(bitrate / 1000) + 256}`), 'the sender starts at the chosen bitrate');
  assert.match(hostRemote, /a=fmtp:\d+ [^\r\n]*stereo=1/);
  const viewerOpus = (await viewer.evaluate(() => window.peerConnections.at(-1).localDescription.sdp)).split('\r\n').find(line => /^a=fmtp:\d+ .*useinbandfec/.test(line)) ?? '';
  assert.ok(/[ ;]stereo=1/.test(viewerOpus) && viewerOpus.includes('maxaveragebitrate=192000'), `the viewer asks for stereo Opus: ${viewerOpus}`);
  // A capture hiccup that the helper heals is shown, and the broadcast carries on.
  await host.evaluate(() => window.nativeFixture.status('recovering'));
  assert.match(await host.locator('#audioStatus').textContent(), /reconnecting/);
  assert.ok(await viewer.evaluate(() => document.getElementById('stream').srcObject?.getVideoTracks().length === 1), 'recovery must not interrupt the broadcast');
  await host.evaluate(() => window.nativeFixture.status('live'));
  assert.match(await host.locator('#audioStatus').textContent(), /Discord excluded · live/);
  await host.click('#muteAudio');
  assert.match(await host.locator('#audioStatus').textContent(), /muted/);
  await host.click('#muteAudio');
  await host.click('#stopButton');
  await viewer.waitForFunction(() => !document.getElementById('stream').srcObject);
  await host.waitForFunction(() => !document.getElementById('shareButton').disabled);
  await host.selectOption('#source', 'window:123:0');
  await host.click('#shareButton');
  await viewer.waitForFunction(() => document.getElementById('stream').videoWidth > 0);
  assert.match(await host.locator('#audioStatus').textContent(), /Selected application/);
  const windowPeak = await level(); assert.ok(windowPeak > 0.02);
  await host.screenshot({ path: shots + '/window-audio-live.png', fullPage: true });
  await host.evaluate(() => window.nativeFixture.fail());
  await viewer.waitForFunction(() => !document.getElementById('stream').srcObject);
  await host.waitForFunction(() => document.getElementById('errorNotice').textContent.includes('revoked'));
  await host.waitForFunction(() => !document.getElementById('shareButton').disabled);
  await host.evaluate(() => { window.nativeFixture.deny = true; });
  await host.click('#shareButton');
  await host.waitForFunction(() => document.getElementById('errorNotice').textContent.includes('denied'));
  assert.equal(await host.evaluate(() => document.getElementById('preview').srcObject), null);
  await host.uncheck('#includeAudio');
  await host.click('#shareButton');
  await viewer.waitForFunction(() => document.getElementById('stream').videoWidth > 0);
  assert.equal(await viewer.evaluate(() => document.getElementById('stream').srcObject.getAudioTracks().length), 0);
  await host.click('#stopButton');
  assert.deepEqual(failures, []);
  console.log(JSON.stringify({ ok: true, verification: 'synthetic PCM -> actual AudioWorklet -> LAN WebRTC decoded samples', displayPeak, windowPeak, gates: ['scope labels', 'start bitrate and stereo negotiation', 'self-healing audio status', 'mute', 'stop/re-share', 'fatal helper stops share', 'startup denial no fallback', 'explicit video-only'], nativeOSCaptureVerified: false, screenshots: shots }, null, 2));
} finally { await browser.close(); await server.close(); }
