import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

async function processor() {
  let Processor;
  const context = vm.createContext({ Float32Array, Number, Math, AudioWorkletProcessor: class { constructor() { this.port = {}; } }, registerProcessor(_name, value) { Processor = value; } });
  vm.runInContext(await readFile(new URL('../public/audio-worklet.js', import.meta.url), 'utf8'), context);
  return new Processor();
}

test('native audio worklet preserves stereo and waits for its cushion before playing', async () => {
  const node = await processor();
  const output = [new Float32Array(128), new Float32Array(128)];
  node.process([], [output]);
  assert.equal(output[0][0], 0);
  const pcm = new Float32Array(3840);
  for (let i = 0; i < pcm.length; i += 2) { pcm[i] = 0.25; pcm[i + 1] = -0.5; }
  node.port.onmessage({ data: pcm });
  node.process([], [output]);
  assert.equal(output[0][127], 0, 'one 40 ms packet is not enough to start on');
  node.port.onmessage({ data: pcm });
  node.port.onmessage({ data: pcm });
  node.process([], [output]);
  assert.equal(output[0][127], 0.25);
  assert.equal(output[1][127], -0.5);
});

test('native audio worklet bounds latency and never emits NaN from malformed input', async () => {
  const node = await processor();
  const pcm = new Float32Array(1920).fill(0.25);
  for (let n = 0; n < 100; n++) node.port.onmessage({ data: pcm });
  assert.ok(node.queuedFrames <= 14400, 'never more than 300 ms behind');
  pcm[0] = NaN; pcm[1] = Infinity;
  node.port.onmessage({ data: pcm });
  const output = [new Float32Array(128), new Float32Array(128)];
  for (let n = 0; n < 100; n++) node.process([], [output]);
  assert.ok(output.every(channel => channel.every(Number.isFinite)));
});

/**
 * Plays `seconds` of audio through the worklet. A 20 ms packet arrives every 20 ms, except that
 * every `stallEvery` seconds nothing arrives for `stallMs` and the missing packets then come at once,
 * which is how macOS delivers captured audio. Returns what a listener would notice.
 */
function play(node, { seconds, stallEvery = 0, stallMs = 0, burstFrames = 0, signal = () => 0.1 } = {}) {
  let written = 0;
  const packet = () => { const pcm = new Float32Array(1920); for (let n = 0; n < 960; n++) pcm[n * 2] = pcm[n * 2 + 1] = signal(written++); return pcm; };
  for (let left = burstFrames; left > 0; left -= 960) node.port.onmessage({ data: packet() });
  const output = [new Float32Array(128), new Float32Array(128)];
  let due = 0, held = 0, dropouts = 0, playing = false, last = null, largestStep = 0, depth = 0, quanta = 0;
  for (let frame = 0; frame < seconds * 48000; frame += 128) {
    const ms = frame / 48;
    while (due <= ms) {
      const stalled = stallEvery && due % (stallEvery * 1000) < stallMs && due >= stallEvery * 1000;
      if (stalled) held++;
      else { for (; held > 0; held--) node.port.onmessage({ data: packet() }); node.port.onmessage({ data: packet() }); }
      due += 20;
    }
    node.process([], [output]);
    const silent = output[0].some(value => value === 0);
    if (playing && silent) dropouts++;
    playing = !silent;
    // Steps are measured within continuous playback only, not across the start of playback.
    if (!silent) for (const value of output[0]) { if (last !== null) largestStep = Math.max(largestStep, Math.abs(value - last)); last = value; }
    else last = null;
    depth += node.queuedFrames; quanta++;
  }
  return { dropouts, largestStep, meanDelayMs: depth / quanta / 48 };
}

test('a catch-up burst does not leave permanent audio delay: the buffer trims back to its cushion', async () => {
  const node = await processor();
  const messages = [];
  node.port.postMessage = message => messages.push(message);
  const result = play(node, { seconds: 4, burstFrames: 12480 }); // 260 ms arrives at once, as after a helper stall
  assert.ok(node.trimmedFrames > 4800, `trimmed ${node.trimmedFrames}`);
  assert.ok(node.queuedFrames <= node.target + 960 + 128, `queued ${node.queuedFrames}`);
  assert.equal(result.dropouts, 0);
  assert.ok(messages.some(message => message.type === 'buffer' && Number.isFinite(message.queuedFrames) && Number.isFinite(message.targetFrames)));
});

test('an evenly arriving stream is never starved and relaxes to the small cushion', async () => {
  const node = await processor();
  const result = play(node, { seconds: 60 });
  assert.equal(result.dropouts, 0);
  assert.equal(node.underruns, 0);
  assert.equal(node.target, 2400, 'even arrivals need only the 50 ms floor');
  assert.ok(node.queuedFrames <= 2400 + 960 + 480 + 128, `queued ${node.queuedFrames}`);
});

test('bursty delivery, as on macOS, plays without dropouts instead of running dry several times a minute', async () => {
  const node = await processor();
  // Nothing for 90 ms every 3 s: the fixed 50 ms cushion used before ran dry on every one of these.
  const result = play(node, { seconds: 90, stallEvery: 3, stallMs: 90 });
  assert.equal(result.dropouts, 0);
  assert.equal(node.underruns, 0);
  assert.ok(node.target >= 4320 && node.target <= 7200, `cushion follows the stalls: ${node.target}`);
  assert.ok(result.meanDelayMs < 150, `delay stays modest: ${result.meanDelayMs}`);
});

test('after running dry the cushion is rebuilt in one go and remembers the longer wait', async () => {
  const node = await processor();
  const result = play(node, { seconds: 30, stallEvery: 10, stallMs: 200 }); // Longer than any cushion allows.
  assert.ok(result.dropouts >= 1 && result.dropouts <= 3, `dropouts ${result.dropouts}`);
  assert.ok(node.underruns >= 1);
  assert.ok(node.target > 6000 && node.target <= 7200, `the cushion grew towards its 150 ms cap: ${node.target}`);
});

test('trimming excess delay is crossfaded, not a hard cut', async () => {
  const node = await processor();
  const tone = n => 0.5 * Math.sin(2 * Math.PI * 100 * n / 48000);
  const result = play(node, { seconds: 4, burstFrames: 12480, signal: tone });
  assert.ok(node.trimmedFrames > 4800);
  // A 100 Hz tone moves 0.0065 per sample; a hard cut across it could jump by up to 1.
  assert.ok(result.largestStep < 0.03, `largest sample step ${result.largestStep}`);
});
