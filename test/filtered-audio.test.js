import test from 'node:test';
import assert from 'node:assert/strict';

const load = () => import('../public/filtered-audio.js');
function environment() {
  const track = { kind: 'audio', stop() { this.stopped = true; } };
  let portHandler, failureHandler, stopped = 0;
  const sent = [];
  const bridge = {
    async startAudio() { return { captureId: 'capture-1', scope: 'application', sampleRate: 48000, channels: 2 }; },
    async stopAudio() { stopped++; },
    onAudioFailure(handler) { failureHandler = handler; return () => { failureHandler = null; }; }
  };
  const context = {
    sampleRate: 48000, audioWorklet: { async addModule() {} }, async resume() {}, async close() { this.closed = true; },
    createMediaStreamDestination() { return { stream: { getAudioTracks: () => [track] } }; }
  };
  const node = { port: { postMessage(value, transfer) { sent.push({ value, transfer }); } }, connect() {}, disconnect() {} };
  const ports = handler => { portHandler = handler; return () => { portHandler = null; }; };
  const options = { contextFactory: () => context, nodeFactory: () => node, ports };
  const port = () => ({ closed: false, close() { this.closed = true; } });
  return { bridge, context, node, track, sent, options, port, open: (captureId, value) => portHandler?.(captureId, value), fail: packet => failureHandler?.(packet), stopped: () => stopped };
}

test('the audio port of the current capture goes straight to the audio thread, others are closed', async () => {
  const { FilteredAudio } = await load();
  const env = environment();
  const audio = new FilteredAudio(env.bridge, env.options);
  const early = env.port(), stale = env.port();
  // The port can arrive before the reply that names the capture it belongs to.
  env.bridge.startAudio = async () => { env.open('old', stale); env.open('capture-1', early); return { captureId: 'capture-1', scope: 'application' }; };
  const result = await audio.start('window:123:0');
  assert.equal(result.track, env.track);
  assert.deepEqual(env.sent, [{ value: { type: 'source', port: early }, transfer: [early] }]);
  assert.ok(stale.closed && !early.closed);
  const late = env.port(), replacement = env.port();
  env.open('old', late);
  assert.ok(late.closed);
  env.open('capture-1', replacement);
  assert.equal(env.sent.at(-1).value.port, replacement);
  await audio.stop();
  assert.deepEqual(env.sent.at(-1).value, { type: 'stop' }, 'the processor is told to end');
  assert.equal(env.stopped(), 1);
  assert.ok(env.track.stopped);
  assert.ok(env.context.closed);
});

test('levels and buffer reports reach the studio, and levels can be switched off', async () => {
  const { FilteredAudio } = await load();
  const env = environment();
  const levels = [], buffers = [];
  const audio = new FilteredAudio(env.bridge, { ...env.options, onLevel: peak => levels.push(peak), onBuffer: report => buffers.push(report) });
  await audio.start('screen:0:0');
  env.node.port.onmessage({ data: { type: 'level', peak: 0.5 } });
  env.node.port.onmessage({ data: { type: 'buffer', queuedFrames: 960, trimmedFrames: 480, stretchedFrames: 240, targetFrames: 480, underruns: 1, receivedFrames: 24000, peak: 0.5 } });
  assert.deepEqual(levels, [0.5]);
  assert.deepEqual(buffers, [{ ms: 20, trimmedMs: 10, stretchedMs: 5, targetMs: 10, underruns: 1, receivedFrames: 24000, peak: 0.5 }]);
  audio.setLevels(false);
  assert.deepEqual(env.sent.at(-1).value, { type: 'levels', on: false });
  await audio.stop();
});

test('only messages the studio window sent to itself can carry an audio port', async () => {
  const { listenForPorts } = await load();
  const target = new EventTarget();
  const seen = [];
  const remove = listenForPorts((captureId, port) => seen.push([captureId, port]), target);
  const message = fields => Object.assign(new Event('message'), { source: target, data: { chdss: 'audio-port', captureId: 'a' }, ports: ['port'] }, fields);
  target.dispatchEvent(message());
  target.dispatchEvent(message({ source: {} }));
  target.dispatchEvent(message({ data: { captureId: 'a' } }));
  target.dispatchEvent(message({ ports: [] }));
  assert.deepEqual(seen, [['a', 'port']]);
  remove();
  target.dispatchEvent(message());
  assert.equal(seen.length, 1);
});

test('filter failure is surfaced rather than replaced by loopback', async () => {
  const { FilteredAudio } = await load();
  const env = environment();
  let failure;
  const audio = new FilteredAudio(env.bridge, { ...env.options, onFailure: message => { failure = message; } });
  await audio.start('screen:0:0');
  env.fail({ captureId: 'old', message: 'Ignore' });
  assert.equal(failure, undefined);
  env.fail({ captureId: 'capture-1', message: 'Capture revoked' });
  assert.equal(failure, 'Capture revoked');
  await audio.stop();
});

test('helper failure arriving before the start reply cannot be lost', async () => {
  const { FilteredAudio } = await load();
  const env = environment();
  env.bridge.startAudio = async () => {
    env.fail({ captureId: 'capture-1', message: 'Crash immediately after ready' });
    return { captureId: 'capture-1', scope: 'display' };
  };
  const audio = new FilteredAudio(env.bridge, env.options);
  await assert.rejects(audio.start('screen:0:0'), /Crash immediately/);
  assert.ok(audio.closed);
});

test('a delayed processor error from a stopped capture cannot stop a new share', async () => {
  const { FilteredAudio } = await load();
  const env = environment();
  let failures = 0;
  const audio = new FilteredAudio(env.bridge, { ...env.options, onFailure: () => { failures++; } });
  await audio.start('screen:0:0');
  const staleCallback = env.node.onprocessorerror;
  await audio.stop();
  staleCallback();
  assert.equal(failures, 0);
});

test('capture recovery is reported for the current capture only and never ends the share', async () => {
  const { FilteredAudio } = await load();
  const env = environment();
  let statusHandler, removed = false, failures = 0;
  env.bridge.onAudioStatus = handler => { statusHandler = handler; return () => { removed = true; }; };
  const seen = [];
  const audio = new FilteredAudio(env.bridge, { ...env.options, onStatus: status => seen.push(status), onFailure: () => { failures++; } });
  await audio.start('screen:0:0');
  statusHandler({ captureId: 'old', state: 'recovering', message: 'stale' });
  statusHandler({ captureId: 'capture-1', state: 'recovering', message: 'Capture service restarted' });
  statusHandler({ captureId: 'capture-1', state: 'live', message: '' });
  assert.deepEqual(seen, [{ state: 'recovering', message: 'Capture service restarted' }, { state: 'live', message: '' }]);
  assert.equal(failures, 0);
  await audio.stop();
  assert.equal(removed, true);
  statusHandler({ captureId: 'capture-1', state: 'recovering', message: 'late' });
  assert.equal(seen.length, 2);
});

test('a desktop bridge without status events still works', async () => {
  const { FilteredAudio } = await load();
  const env = environment();
  const audio = new FilteredAudio(env.bridge, env.options);
  assert.equal((await audio.start('screen:0:0')).track, env.track);
  await audio.stop();
});

test('a clock that stops with its output device continues without one', async () => {
  const { ClockGuard } = await load();
  let now = 0;
  const calls = [];
  const context = { currentTime: 1, state: 'running', async setSinkId(sink) { calls.push(sink); }, async resume() { calls.push('resume'); } };
  const guard = new ClockGuard(context, { now: () => now, interval: 1e6 });
  try {
    assert.equal(await guard.check(), false);
    now = 1000; context.currentTime = 2;
    assert.equal(await guard.check(), false, 'a running clock is left alone');
    now = 2000;
    assert.equal(await guard.check(), false, 'a short hesitation is not a failure');
    now = 2600;
    assert.equal(await guard.check(), true);
    assert.deepEqual(calls, [{ type: 'none' }, 'resume']);
    now = 3000;
    assert.equal(await guard.check(), false, 'attempts are spaced out');
  } finally { guard.stop(); }
});
