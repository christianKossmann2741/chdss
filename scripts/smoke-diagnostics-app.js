// Checks the diagnostics build as it was packaged, on Windows, after `npm run dist:win` and
// `npm run dist:win:diagnostics`:
//   1. it is a separate executable whose packaged manifest carries the diagnostics flag;
//   2. the packaged audio helper reports its steps when asked to, and does not crash doing so;
//   3. the application, started the way the portable launcher starts it, writes one session log
//      beside the executable without anyone touching it;
//   4. driven through a share, it records the attempt and writes nothing that grants access.
// Whether a share (and its audio) can start depends on the machine: either outcome must be logged.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const unpacked = resolve('dist/win-unpacked');
const outcome = {};

// 1. Two executables, one flag.
const regular = resolve(`dist/CHDSS-${version}-Windows-Portable.exe`);
const diagnostic = resolve(`dist/CHDSS-${version}-Windows-Portable-Diagnostics.exe`);
for (const file of [regular, diagnostic]) assert.ok(existsSync(file) && statSync(file).size > 50_000_000, `${file} was built`);
const manifest = JSON.parse(require('@electron/asar').extractFile(join(unpacked, 'resources', 'app.asar'), 'package.json').toString());
assert.equal(manifest.chdssBuild, 'diagnostics', 'the packaged manifest marks the diagnostics build');
assert.equal(manifest.version, version);
const helper = join(unpacked, 'resources', 'native', 'chdss-audio.exe');
assert.ok(existsSync(helper), 'the audio helper is packaged');

// 2. The helper on its own, for eight seconds of a screen share.
{
  const child = spawn(helper, ['--source', 'screen:0:0', '--diagnostics'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let text = '', bytes = 0;
  child.stderr.on('data', chunk => { text += chunk.toString('utf8'); });
  child.stdout.on('data', chunk => { bytes += chunk.length; });
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })));
  const early = await Promise.race([exited, new Promise(done => setTimeout(() => done(null), 8000))]);
  if (!early) child.stdin.end();
  const exit = early ?? await Promise.race([exited, new Promise(done => setTimeout(() => { child.kill(); done({ code: 'did not stop', signal: null }); }, 5000))]);
  const lines = text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return { type: 'raw', message: line }; } });
  console.log('--- audio helper with --diagnostics');
  for (const line of lines) console.log(`  ${line.type}: ${line.message ?? JSON.stringify(line)}`);
  const logged = lines.filter(line => line.type === 'log').map(line => line.message);
  assert.ok(logged.some(message => /^Windows \d+\.\d+ build \d+, helper process \d+$/.test(message)), 'the helper reports the Windows version first');
  const ready = lines.some(line => line.type === 'ready');
  // Stopped when asked to (0), or refused with a reason (1). Anything else is a crash.
  assert.ok(ready ? exit.code === 0 : exit.code === 1 && lines.some(line => line.type === 'error'), `the helper ended cleanly: ${JSON.stringify(exit)}`);
  if (ready) {
    assert.ok(logged.some(message => /^\d+ processes listed through /.test(message)), 'the process list is reported');
    assert.ok(logged.some(message => /^default output device: /.test(message)), 'the output device is reported');
    assert.ok(logged.some(message => /^process capture works on this system: a test stream opened in \d+ ms( with the default buffer size)?$/.test(message)), 'the capture probe is reported');
    assert.ok(logged.some(message => /^last \d+ ms: \d+ passes \(slowest \d+ ms\), \d+ blocks sent, loudest /.test(message)), 'a five-second summary is reported');
    assert.ok(logged.some(message => /^capture ended: CHDSS closed the control pipe$/.test(message)), 'the reason for stopping is reported');
    assert.ok(bytes > 48000 * 8 * 4, `audio blocks were written while it ran (${bytes} bytes)`);
  }
  outcome.helper = ready ? `captured for 8 s, ${bytes} bytes of audio` : `refused: ${lines.find(line => line.type === 'error')?.message}`;
}

// 3. The application on its own, as a person starts it: no automation attached.
{
  const beside = await mkdtemp(join(tmpdir(), 'chdss-portable-'));
  const child = spawn(join(unpacked, 'CHDSS.exe'), [], { env: { ...process.env, PORTABLE_EXECUTABLE_DIR: beside, CHDSS_PORT: '41787' }, stdio: 'ignore', windowsHide: false });
  const read = () => { try { const dir = join(beside, 'CHDSS-Logs'); return readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'); } catch { return ''; } };
  for (let n = 0; n < 120 && !/ sources listed: /.test(read()); n++) await new Promise(done => setTimeout(done, 500));
  await new Promise(done => setTimeout(done, 2000));
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  const text = read();
  console.log(`--- started without automation, session log in ${join(beside, 'CHDSS-Logs')}`);
  console.log(text);
  assert.equal(readdirSync(join(beside, 'CHDSS-Logs')).length, 1, 'one launch, one session log');
  for (const pattern of [/ diagnostics build started on win32/, / log file: /, / studio window loaded/, / studio: studio ready: Mozilla/, / sources listed: \d+ screens, \d+ windows/]) assert.match(text, pattern);
  outcome.unattendedLaunch = `${text.trimEnd().split('\n').length} lines logged, ${(text.match(/ studio console (error|warning): /g) ?? []).length} console errors or warnings`;
}

// 4. The application, driven through a share.
const folder = await mkdtemp(join(tmpdir(), 'chdss-portable-'));
const app = await electron.launch({ executablePath: join(unpacked, 'CHDSS.exe'), env: { ...process.env, PORTABLE_EXECUTABLE_DIR: folder, CHDSS_PORT: '41788' }, timeout: 90_000 });
let secrets = {};
try {
  const page = await app.firstWindow({ timeout: 90_000 });
  await page.waitForFunction(() => /diagnostics build/.test(document.getElementById('versionLabel')?.textContent ?? ''), null, { timeout: 60_000 });
  secrets = await page.evaluate(async () => { const details = await window.chdss.details(); return { host: details.hostToken, viewer: String(details.viewerUrls[0] ?? '').split('#')[1] ?? '', log: details.diagnostics }; });
  assert.ok(secrets.log.startsWith(join(folder, 'CHDSS-Logs')), `the studio knows where its log is: ${secrets.log}`);
  await page.waitForFunction(() => document.getElementById('source').options.length > 0 || !document.getElementById('errorNotice').classList.contains('hidden'), null, { timeout: 30_000 });
  const sources = await page.evaluate(() => [...document.getElementById('source').options].map(option => option.value));
  outcome.sources = sources.length;
  const screen = sources.find(id => id.startsWith('screen:'));
  const share = async seconds => {
    await page.click('#shareButton');
    const result = await (await page.waitForFunction(() => {
      if (!document.getElementById('stopButton').classList.contains('hidden')) return 'live';
      const notice = document.getElementById('errorNotice');
      return !notice.classList.contains('hidden') && !document.getElementById('shareButton').disabled ? `failed: ${notice.textContent}` : null;
    }, null, { timeout: 60_000 })).jsonValue();
    if (result !== 'live') return result;
    await page.waitForTimeout(seconds * 1000);
    await page.click('#stopButton');
    await page.waitForFunction(() => { const button = document.getElementById('shareButton'); return !button.disabled && !button.classList.contains('hidden'); }, null, { timeout: 30_000 });
    return result;
  };
  if (screen) {
    await page.selectOption('#source', screen);
    outcome.shareWithAudio = await share(12);
    if (outcome.shareWithAudio !== 'live') { await page.uncheck('#includeAudio'); outcome.shareVideoOnly = await share(7); }
  }
} finally {
  await Promise.race([app.close(), new Promise(done => setTimeout(done, 20_000))]).catch(() => {});
  try { app.process().kill(); } catch { /* Already gone. */ }
}

const logs = join(folder, 'CHDSS-Logs');
const files = readdirSync(logs);
assert.deepEqual(files.filter(name => !/^CHDSS-session-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.log$/.test(name)), [], 'only session logs are written');
assert.equal(files.length, 1, 'one launch, one session log');
const log = readFileSync(join(logs, files[0]), 'utf8');
console.log(`--- ${join(logs, files[0])}`);
console.log(log);
const expect = (pattern, what) => assert.match(log, pattern, `the session log shows ${what}`);
expect(new RegExp(`CHDSS ${version.replaceAll('.', '\\.')} diagnostics build started on win32`), 'the build');
expect(/ system: win32 \d+\.\d+\.\d+ \(Windows /, 'the system');
expect(/ runtime: Electron \d+\S* · Chromium \S+ · Node \S+ · packaged · helper .*chdss-audio\.exe/, 'the runtime');
expect(/ log file: .*CHDSS-Logs.*CHDSS-session-/, 'its own location');
expect(/ displays: \d+x\d+ @/, 'the displays');
expect(/ viewer server listening on port 41788/, 'the viewer server');
expect(/ studio window loaded/, 'the window');
expect(/ studio: studio ready: Mozilla/, 'the studio');
expect(/ sources listed: \d+ screens, \d+ windows/, 'the sources');
expect(/ quitting/, 'the shutdown');
if (outcome.shareWithAudio) {
  expect(/ studio: starting: screen source, .* audio on/, 'the attempt to share');
  expect(/ audio helper launched \(pid \d+\) for screen:\d+:\d+ with --diagnostics/, 'the helper launch');
  expect(/ audio helper: Windows \d+\.\d+ build \d+, helper process \d+/, "the helper's own report");
  expect(/ audio helper exited \(pid \d+, /, 'the helper exit');
  expect(outcome.shareWithAudio === 'live' ? / studio: share started: screen \d+x\d+/ : / studio: share could not start: /, 'how the share with audio went');
}
if (outcome.shareWithAudio === 'live') {
  expect(/ audio from helper, last \d\.\d s: /, 'the audio arriving from the helper');
  expect(/ audio helper: last \d+ ms: \d+ passes/, "the helper's summary");
  expect(/ studio: capture: video \d+x\d+ at \d+ fps/, 'the capture state');
  expect(/ studio: audio path: clock running/, 'the audio path');
  expect(/ studio: share stopped: by the host/, 'the share stopping');
}
if (outcome.shareVideoOnly) expect(outcome.shareVideoOnly === 'live' ? / studio: share started: screen \d+x\d+ .* audio off/ : / studio: share could not start: /, 'how the video-only share went');
for (const [name, secret] of Object.entries({ 'the host token': secrets.host, 'the viewer invitation': secrets.viewer })) assert.ok(secret && !log.includes(secret), `${name} is not in the log`);
console.log(JSON.stringify({ ok: true, verification: 'packaged diagnostics build started on this machine; session log read back', ...outcome }, null, 2));
