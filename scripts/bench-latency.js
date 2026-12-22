/**
 * How old are picture and sound when a viewer on the local network receives them?
 *
 *   node scripts/bench-latency.js [--scene text|cuts|motion] [--preset balanced|motion|detail|economy|ultra]
 *                                 [--viewers 1] [--stalls 0] [--rounds 1] [--sharpness] [--compare <other checkout>]
 *
 * Runs the real studio and viewer pages in Electron with a synthetic screen that carries its time of
 * capture in the picture, and a tone with a pulse every second. Windows stay hidden and silent.
 * Absolute numbers depend on what else the computer is doing: compare runs made alternately
 * (`--compare`), and trust the median. `--stalls 60` holds audio back the way macOS does.
 * `--sharpness` compares received pictures with the originals (PSNR in dB, higher is better); that
 * work delays the viewer, so read latency from a run without it.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const quantile = (values, part) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]; };
const round = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;

if (process.versions.electron) await inElectron(JSON.parse(process.env.CHDSS_BENCH));
else await launch();

async function launch() {
  const option = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index < 0 ? fallback : process.argv[index + 1]; };
  const { presets } = await import('../public/broadcast.js');
  const preset = option('preset', 'balanced');
  if (!presets[preset]) throw new Error(`Unknown preset ${preset}.`);
  const { default: electron } = await import('electron');
  const roots = [resolve(here, '..'), ...(option('compare') ? [resolve(option('compare'))] : [])];
  const rows = [];
  for (let n = 0; n < Number(option('rounds', 1)); n++) for (const root of roots) {
    const { height, fps } = presets[preset];
    const settings = { root, preset, fps, height, width: Math.round(height * 16 / 9), scene: option('scene', 'text'), viewers: Number(option('viewers', 1)), stalls: Number(option('stalls', 0)), sharpness: process.argv.includes('--sharpness'), profile: mkdtempSync(join(tmpdir(), 'chdss-bench-')) };
    const child = spawn(electron, [fileURLToPath(import.meta.url)], { env: { ...process.env, CHDSS_BENCH: JSON.stringify(settings) }, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    await new Promise(done => child.once('close', done));
    rmSync(settings.profile, { recursive: true, force: true });
    const line = output.split('\n').find(text => text.startsWith('RESULT '));
    if (!line) { console.error(output); throw new Error('The benchmark did not finish.'); }
    rows.push({ version: root === roots[0] ? 'this checkout' : 'compared', ...JSON.parse(line.slice(7)) });
    console.table(rows.slice(-1));
  }
  if (rows.length > 1) console.table(rows);
}

async function inElectron(settings) {
  const { app, BrowserWindow, ipcMain, MessageChannelMain, powerSaveBlocker, session } = await import('electron');
  const { root, preset, scene, width, height, fps, viewers, stalls, sharpness, profile } = settings;
  const leave = error => { console.error(error?.stack ?? error); app.exit(1); };
  process.on('uncaughtException', leave).on('unhandledRejection', leave);
  setTimeout(() => leave('The benchmark timed out.'), 90_000).unref();
  app.setPath('userData', profile);
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  const optional = async file => existsSync(join(root, file)) ? import(pathToFileURL(join(root, file))) : null;
  const trials = await optional('src/webrtc-trials.js'), channel = await optional('src/audio-channel.js');
  if (trials) app.commandLine.appendSwitch('force-fieldtrials', trials.fieldTrials());
  const { createShareServer } = await optional('src/server.js');
  const sleep = ms => new Promise(done => setTimeout(done, ms));
  app.whenReady().then(run).catch(leave);

  async function run() {
    powerSaveBlocker.start('prevent-display-sleep'); // As CHDSS does while sharing: no App Nap.
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => callback({ responseHeaders: Object.fromEntries(Object.entries(details.responseHeaders).filter(([name]) => name.toLowerCase() !== 'content-security-policy')) }));
    const share = await createShareServer({ port: 0, token: 'bench-viewer', hostToken: 'bench-host', host: '127.0.0.1' });
    const open = async (role, path, measure = false) => {
      const configuration = { role, measure, scene, width, height, fps, compareEvery: sharpness ? fps : 0, sceneSource: readFileSync(join(here, 'bench/scene.js'), 'utf8') };
      const window = new BrowserWindow({ show: false, width: 1160, height: 850, webPreferences: { preload: join(here, 'bench/preload.cjs'), additionalArguments: [`--bench=${JSON.stringify(configuration)}`], contextIsolation: false, nodeIntegration: false, sandbox: false, backgroundThrottling: false } });
      window.webContents.setAudioMuted(role === 'viewer');
      await window.loadURL(share.localUrl + path);
      return window;
    };
    let studio, timer, send, waiting = 0;
    const pulses = [];
    ipcMain.on('bench:audio-ack', () => { waiting = Math.max(0, waiting - 1); });
    ipcMain.handle('bench:audio-stop', () => clearInterval(timer));
    ipcMain.handle('bench:audio-start', () => {
      const captureId = 'bench';
      if (channel) {
        const { port1, port2 } = new MessageChannelMain();
        const audio = new channel.AudioChannel(port1);
        studio.webContents.postMessage('bench:audio-port', { captureId }, [port2]);
        send = samples => { audio.send(samples.slice(0, 3840)); audio.send(samples.slice(3840)); };
      } else send = samples => { if (waiting < 8) { waiting++; studio.webContents.send('bench:audio', { captureId, samples }); } };
      timer = setInterval(produce, 1);
      return { captureId, sampleRate: 48000, channels: 2, scope: 'display' };
    });
    // 20 ms buffers that are ready 18 ms after their last sample, as measured with ScreenCaptureKit.
    const began = Date.now(), held = [];
    let buffers = 0, stalledUntil = 0;
    function produce() {
      const now = Date.now();
      if (studio.isDestroyed()) return clearInterval(timer);
      if (now - began - buffers * 20 > 1000) buffers = Math.floor((now - began) / 20) - 2;
      for (; began + (buffers + 1) * 20 + 18 <= now; buffers++) {
        const pcm = new Float32Array(1920);
        for (let n = 0; n < 960; n++) {
          const frame = buffers * 960 + n, into = frame % 48000;
          if (!into) pulses.push(began + frame / 48);
          pcm[n * 2] = pcm[n * 2 + 1] = into < 480 ? (into < 240 ? 0.9 : -0.9) : Math.sin(frame * 2 * Math.PI * 440 / 48000) * 0.18;
        }
        held.push(new Uint8Array(pcm.buffer));
      }
      if (stalls && now > stalledUntil + 900 && Math.random() < 0.0008) stalledUntil = now + 50 + Math.random() * stalls;
      if (now >= stalledUntil) for (const samples of held.splice(0)) send(samples);
    }
    studio = await open('studio', '/host.html');
    await sleep(700);
    await studio.webContents.executeJavaScript(`{ const preset = document.getElementById('preset'); if (![...preset.options].some(option => option.value === '${preset}')) throw new Error('This version has no such preset.'); preset.value = '${preset}'; preset.onchange(); document.getElementById('shareButton').click(); }`);
    await sleep(1500);
    const windows = [];
    for (let n = 0; n < viewers; n++) windows.push(await open('viewer', '/#bench-viewer', !n)); // The first one measures, the others just watch.
    await sleep(9000);
    const from = Date.now(), usage = [];
    app.getAppMetrics();
    for (let n = 0; n < 12; n++) { await sleep(1000); usage.push(app.getAppMetrics().find(entry => entry.pid === studio.webContents.getOSProcessId())?.cpu.percentCPUUsage ?? 0); }
    const result = await windows[0].webContents.executeJavaScript('window.benchResult');
    const statistics = await studio.webContents.executeJavaScript(`(async () => { for (const peer of window.benchPeers) if (peer.connectionState === 'connected') { const reports = await peer.getStats(); for (const report of reports.values()) if (report.type === 'outbound-rtp' && report.kind === 'video') return { codec: reports.get(report.codecId)?.mimeType.split('/')[1], encoder: report.encoderImplementation, size: report.frameWidth + 'x' + report.frameHeight, encodeMs: report.totalEncodeTime / report.framesEncoded * 1000 }; } })()`);
    clearInterval(timer);
    if (result.error) throw new Error(result.error);
    const video = result.video.filter(([at]) => at >= from).map(([, age]) => age);
    const audio = result.audio.filter(at => at >= from).map(at => at - pulses.findLast(time => time <= at)).filter(age => age < 900);
    console.log(`RESULT ${JSON.stringify({ codec: statistics?.codec, encoder: statistics?.encoder, size: statistics?.size, fps: round(video.length / 12), 'video ms': quantile(video, 0.5) ?? null, 'video p95': quantile(video, 0.95) ?? null, 'audio ms': round(quantile(audio, 0.5)), 'encode ms': round(statistics?.encodeMs), 'first picture ms': result.first - result.opened, ...(sharpness ? { 'sharpness dB': round(result.sharpness.slice(5).reduce((sum, value) => sum + value, 0) / (result.sharpness.length - 5)) } : {}), 'studio cpu %': round(usage.reduce((sum, value) => sum + value, 0) / usage.length) })}`);
    app.exit(0);
  }
}
