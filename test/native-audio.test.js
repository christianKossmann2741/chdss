import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

const load = () => import('../src/native-audio.js');
const fixture = (mode = 'ready') => (_command, args) => spawn(process.execPath, ['--input-type=module', '-e', `
  const mode = ${JSON.stringify(mode)};
  if (mode === 'error') { console.error(JSON.stringify({type:'error',message:'Filtering denied'})); process.exit(1); }
  if (mode === 'wrong-format') console.error(JSON.stringify({type:'ready',sampleRate:44100,channels:2,scope:'display'}));
  else console.error(JSON.stringify({type:'ready',sampleRate:48000,channels:2,scope:'display'}));
  const block = Buffer.alloc(7680); for (let n = 0; n < 1920; n++) block.writeFloatLE(0.25, n * 4);
  const timer = setInterval(() => { process.stdout.write(block.subarray(0,13)); process.stdout.write(block.subarray(13)); }, 20);
  process.stdin.resume(); process.stdin.on('end', () => { clearInterval(timer); process.exit(0); });
`, '--', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });

test('native PCM is framed into bounded stereo blocks with a capture identifier', async () => {
  const { NativeAudioCapture } = await load();
  const audio = new NativeAudioCapture({ spawn: fixture(), helperPath: 'fixture' });
  try {
    const ready = await audio.start('screen:0:0');
    const [packet] = await once(audio, 'data');
    assert.equal(ready.sampleRate, 48000);
    assert.equal(packet.captureId, ready.captureId);
    assert.equal(packet.samples.byteLength, 3840, 'audio is passed on every 10 ms');
    assert.equal(packet.samples.buffer.byteLength, 3840, 'a packet owns its memory, so sending it copies nothing else');
    assert.equal(new DataView(packet.samples.buffer, packet.samples.byteOffset).getFloat32(0, true), 0.25);
  } finally { await audio.stop(); }
});

test('native capture fails closed on helper denial and incompatible formats', async () => {
  const { NativeAudioCapture } = await load();
  for (const mode of ['error', 'wrong-format']) {
    const audio = new NativeAudioCapture({ spawn: fixture(mode), helperPath: 'fixture' });
    await assert.rejects(audio.start('screen:0:0'), /Filtering denied|format/);
    await audio.stop();
  }
});

test('source IDs are validated before a native process can be launched', async () => {
  const { NativeAudioCapture } = await load();
  let launches = 0;
  const audio = new NativeAudioCapture({ spawn() { launches++; throw new Error('Should not run'); } });
  for (const id of ['screen:0:0;whoami', 'window:12', 'window:-1:0', 'anything', null]) await assert.rejects(audio.start(id), /source/i);
  assert.equal(launches, 0);
});

test('stop during native startup prevents a late ready result', async () => {
  const { NativeAudioCapture } = await load();
  const audio = new NativeAudioCapture({ spawn: fixture(), helperPath: 'fixture' });
  const starting = audio.start('window:123:0');
  const rejected = assert.rejects(starting, /cancel|stop/i);
  await audio.stop();
  await rejected;
});

test('desktop capture can never request unfiltered loopback audio', async () => {
  const main = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.doesNotMatch(main, /audio:\s*'loopback'/);
  assert.match(main, /chdss:audio-start/);
  assert.match(main, /chdss:audio-stop/);
});

test('overlapping stops await helper exit before another capture can spawn', async () => {
  const { NativeAudioCapture } = await load();
  const children = [];
  let overlap = false;
  const launch = (_command, args) => {
    if (children.some(child => child.exitCode === null)) overlap = true;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      console.error(JSON.stringify({type:'ready',sampleRate:48000,channels:2,scope:'display'}));
      process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), 150));
    `, '--', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child); return child;
  };
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture' });
  try {
    await audio.start('screen:0:0');
    const firstStop = audio.stop();
    await audio.stop();
    assert.notEqual(children[0].exitCode, null, 'a second stop must not complete while old helper remains alive');
    await audio.start('screen:0:0');
    await firstStop;
    assert.equal(overlap, false);
  } finally { await audio.stop(); }
});

// A scripted helper: each launch plays the next behaviour in `script`.
const scripted = script => {
  let launches = 0;
  const launch = (_command, args) => {
    const behaviour = script[Math.min(launches++, script.length - 1)];
    return spawn(process.execPath, ['--input-type=module', '-e', `
      const behaviour = ${JSON.stringify(behaviour)};
      const say = message => console.error(JSON.stringify(message));
      if (behaviour.startError) { say({ type: 'error', message: behaviour.startError, code: behaviour.code }); process.exit(1); }
      say({ type: 'ready', sampleRate: 48000, channels: 2, scope: behaviour.scope ?? 'display' });
      const block = Buffer.alloc(7680); for (let n = 0; n < 1920; n++) block.writeFloatLE(behaviour.level ?? 0.25, n * 4);
      const timer = setInterval(() => process.stdout.write(block), 20);
      if (behaviour.status) setTimeout(() => say({ type: 'status', state: behaviour.status, message: 'capture service busy' }), 40);
      if (behaviour.crashAfter) setTimeout(() => process.exit(7), behaviour.crashAfter);
      if (behaviour.errorAfter) setTimeout(() => { say({ type: 'error', message: behaviour.error, code: behaviour.code }); process.exit(1); }, behaviour.errorAfter);
      process.stdin.resume(); process.stdin.on('end', () => { clearInterval(timer); process.exit(0); });
    `, '--', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  };
  launch.count = () => launches;
  return launch;
};
const collect = audio => {
  const events = { status: [], failure: [] };
  audio.on('status', packet => events.status.push(packet));
  audio.on('failure', packet => events.failure.push(packet));
  return events;
};
const until = async (predicate, description) => {
  for (let n = 0; n < 400; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(`Timed out waiting for ${description}`);
};

test('a helper that dies mid-share is relaunched instead of ending the broadcast', async () => {
  const { NativeAudioCapture } = await load();
  const launch = scripted([{ crashAfter: 80, level: 0.25 }, { level: 0.5 }]);
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture', restartDelay: 10 });
  const events = collect(audio);
  try {
    const ready = await audio.start('screen:0:0');
    await until(() => events.status.some(packet => packet.state === 'live'), 'the relaunched helper');
    assert.equal(launch.count(), 2);
    assert.deepEqual(events.status.map(packet => packet.state), ['recovering', 'live']);
    assert.ok(events.status.every(packet => packet.captureId === ready.captureId));
    assert.deepEqual(events.failure, []);
    // Audio from the relaunched helper carries the same capture identifier, so the studio keeps playing it.
    let packet;
    do { [packet] = await once(audio, 'data'); } while (new DataView(packet.samples.buffer, packet.samples.byteOffset).getFloat32(0, true) !== 0.5);
    assert.equal(packet.captureId, ready.captureId);
  } finally { await audio.stop(); }
});

test('a final helper verdict ends capture without a relaunch', async () => {
  const { NativeAudioCapture } = await load();
  const launch = scripted([{ errorAfter: 60, error: 'Selected window was closed', code: 'source-gone' }]);
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture', restartDelay: 10 });
  const events = collect(audio);
  try {
    const ready = await audio.start('window:123:0');
    await until(() => events.failure.length, 'the failure');
    assert.deepEqual(events.failure, [{ captureId: ready.captureId, message: 'Selected window was closed', code: 'source-gone' }]);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(launch.count(), 1);
    assert.deepEqual(events.status, []);
  } finally { await audio.stop(); }
});

test('an uncoded helper error is retried, and a relaunch that is refused for good fails', async () => {
  const { NativeAudioCapture } = await load();
  const launch = scripted([{ errorAfter: 60, error: 'Capture service unavailable' }, { startError: 'Screen Recording permission is required', code: 'permission' }]);
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture', restartDelay: 10 });
  const events = collect(audio);
  try {
    await audio.start('screen:0:0');
    await until(() => events.failure.length, 'the failure');
    assert.equal(launch.count(), 2);
    assert.match(events.failure[0].message, /permission/i);
    assert.deepEqual(events.status.map(packet => packet.state), ['recovering']);
  } finally { await audio.stop(); }
});

test('a helper that keeps crashing ends capture after a bounded number of relaunches', async () => {
  const { NativeAudioCapture } = await load();
  const launch = scripted([{ crashAfter: 30 }]);
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture', restartDelay: 5, restartLimit: 2 });
  const events = collect(audio);
  try {
    await audio.start('screen:0:0');
    await until(() => events.failure.length, 'the failure');
    assert.equal(launch.count(), 3, 'the first launch plus two relaunches');
    assert.match(events.failure[0].message, /stopped/);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(launch.count(), 3);
  } finally { await audio.stop(); }
});

test('a relaunched helper may not return with a different capture scope', async () => {
  const { NativeAudioCapture } = await load();
  const launch = scripted([{ crashAfter: 40, scope: 'application' }, { scope: 'display' }]);
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture', restartDelay: 5 });
  const events = collect(audio);
  try {
    await audio.start('window:123:0');
    await until(() => events.failure.length, 'the failure');
    assert.match(events.failure[0].message, /scope/);
    assert.ok(!events.status.some(packet => packet.state === 'live'));
  } finally { await audio.stop(); }
});

test('stopping during recovery cancels the relaunch; helper status lines are forwarded', async () => {
  const { NativeAudioCapture } = await load();
  const launch = scripted([{ status: 'recovering', crashAfter: 120 }]);
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture', restartDelay: 200 });
  const events = collect(audio);
  const ready = await audio.start('screen:0:0');
  await until(() => events.status.length >= 2, 'helper status and the crash');
  assert.deepEqual(events.status[0], { captureId: ready.captureId, state: 'recovering', message: 'capture service busy' });
  await audio.stop();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(launch.count(), 1, 'no helper may start after stop');
  assert.deepEqual(events.failure, []);
});

test('every step of a helper launch is traced, and extra helper arguments are passed on', async () => {
  const { NativeAudioCapture } = await load();
  let seen;
  const launch = (_command, args) => {
    seen = args;
    return spawn(process.execPath, ['--input-type=module', '-e', `
      const say = message => console.error(JSON.stringify(message));
      say({ type: 'log', message: 'Windows 10.0 build 19045, helper process 4242' });
      console.error('ALSA lib: not JSON at all');
      say({ type: 'ready', sampleRate: 48000, channels: 2, scope: 'display' });
      say({ type: 'log', message: 'capturing [1234 chrome.exe]' });
      setTimeout(() => process.exit(7), 80);
      process.stdin.resume();
    `, '--', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  };
  const audio = new NativeAudioCapture({ spawn: launch, helperPath: 'fixture', restartDelay: 10, restartLimit: 1, helperArguments: ['--diagnostics'] });
  const traces = [];
  audio.on('trace', packet => traces.push(packet));
  const events = collect(audio);
  try {
    const ready = await audio.start('screen:0:0');
    assert.deepEqual(seen, ['--source', 'screen:0:0', '--diagnostics']);
    await until(() => events.failure.length, 'the crashes to exhaust the relaunch limit');
    const text = traces.map(packet => packet.message);
    assert.ok(traces.every(packet => packet.captureId === ready.captureId));
    assert.match(text[0], /^helper launched \(pid \d+\) for screen:0:0 with --diagnostics$/);
    assert.ok(text.includes('helper: Windows 10.0 build 19045, helper process 4242'));
    assert.ok(text.includes('helper stderr: ALSA lib: not JSON at all'));
    assert.ok(text.some(line => /^helper ready after \d+ ms: display audio$/.test(line)));
    assert.ok(text.includes('helper: capturing [1234 chrome.exe]'));
    assert.ok(text.some(line => /^helper exited \(pid \d+, code 7\) after \d+\.\d s$/.test(line)));
    assert.ok(text.some(line => /^relaunching the helper in 10 ms \(attempt 1 of 1 within 60 s\): Filtered system audio stopped unexpectedly \(7\)\.$/.test(line)));
  } finally { await audio.stop(); }
});

test('without listeners or extra arguments the helper is launched exactly as before', async () => {
  const { NativeAudioCapture } = await load();
  let seen;
  const audio = new NativeAudioCapture({ spawn: (command, args) => { seen = args; return fixture()(command, args); }, helperPath: 'fixture' });
  try {
    await audio.start('window:123:0');
    assert.deepEqual(seen, ['--source', 'window:123:0']);
  } finally { await audio.stop(); }
});
