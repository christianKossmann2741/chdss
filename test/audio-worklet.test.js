import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../public/audio-worklet.js', import.meta.url), 'utf8');
function processor() {
  let Processor;
  new Function('AudioWorkletProcessor', 'registerProcessor', source)(class { constructor() { this.port = {}; } }, (_name, value) => { Processor = value; });
  return new Processor();
}
const stereo = (frames = 128) => [new Float32Array(frames), new Float32Array(frames)];

test('native audio worklet preserves stereo exactly and waits for its cushion before playing', () => {
  const node = processor();
  const output = stereo();
  node.process([], [output]);
  assert.equal(output[0][0], 0);
  const pcm = new Float32Array(3840);
  for (let i = 0; i < pcm.length; i += 2) { pcm[i] = 0.25; pcm[i + 1] = -0.5; }
  node.port.onmessage({ data: pcm });
  node.process([], [output]);
  assert.equal(output[0][127], 0, 'one 40 ms packet is not enough to start on');
  node.port.onmessage({ data: pcm });
  for (let n = 0; n < 4; n++) node.process([], [output]); // The first 5 ms fade in.
  assert.equal(output[0][127], 0.25);
  assert.equal(output[1][127], -0.5);
});

test('native audio worklet bounds latency and never emits NaN from malformed input', () => {
  const node = processor();
  const pcm = new Float32Array(1920).fill(0.25);
  for (let n = 0; n < 100; n++) node.port.onmessage({ data: pcm });
  assert.ok(node.queued <= 14400, 'never more than 300 ms behind');
  pcm[0] = NaN; pcm[1] = Infinity; pcm[2] = -7;
  node.port.onmessage({ data: pcm });
  node.port.onmessage({ data: new Float32Array(3) }); // Half a frame is not audio.
  const output = stereo();
  for (let n = 0; n < 200; n++) { node.process([], [output]); assert.ok(output.every(channel => channel.every(value => Number.isFinite(value) && Math.abs(value) <= 1.5))); }
});

test('audio arrives through a port of its own, and every packet is acknowledged', () => {
  const node = processor();
  const acknowledged = [];
  const port = { postMessage: value => acknowledged.push(value), close() { this.closed = true; } };
  node.port.onmessage({ data: { type: 'source', port } });
  // The main process sends bytes; they may sit anywhere in their buffer.
  const bytes = new Uint8Array(new Float32Array([0.5, -0.25, 0.125, 1]).buffer);
  const shifted = new Uint8Array(17); shifted.set(bytes, 1);
  port.onmessage({ data: bytes });
  port.onmessage({ data: shifted.subarray(1) });
  port.onmessage({ data: 'noise' });
  assert.equal(acknowledged.length, 3);
  assert.equal(node.queued, 4);
  assert.deepEqual([...node.ring.subarray(0, 8)], [0.5, -0.25, 0.125, 1, 0.5, -0.25, 0.125, 1]);
  const next = { postMessage() {}, close() {} };
  node.port.onmessage({ data: { type: 'source', port: next } });
  assert.ok(port.closed, 'a new port replaces the old one');
  node.port.onmessage({ data: { type: 'stop' } });
  assert.equal(node.process([], [stereo()]), false, 'a stopped processor lets itself be collected');
});

/**
 * Plays `seconds` of audio through the worklet. A 20 ms packet arrives every 20 ms, except that
 * every `stallEvery` seconds nothing arrives for `stallMs` and the missing packets then come at once,
 * which is how macOS delivers captured audio. Returns what a listener would notice.
 */
function play(node, { seconds, stallEvery = 0, stallMs = 0, burstFrames = 0, drift = 1, signal = n => 0.4 * Math.sin(2 * Math.PI * 220 * n / 48000) } = {}) {
  let written = 0;
  const packet = () => { const pcm = new Float32Array(1920); for (let n = 0; n < 960; n++) pcm[n * 2] = pcm[n * 2 + 1] = signal(written++); return pcm; };
  for (let left = burstFrames; left > 0; left -= 960) node.port.onmessage({ data: packet() });
  const output = stereo();
  let due = 0, held = 0, gaps = 0, silentMs = 0, quiet = 0, last = 0, largestStep = 0, started = false;
  const delays = [];
  for (let frame = 0; frame < seconds * 48000; frame += 128) {
    const ms = frame / 48 * drift;
    while (due <= ms) {
      const stalled = stallEvery && due >= stallEvery * 1000 && due % (stallEvery * 1000) < stallMs;
      if (stalled) held++;
      else { for (; held > 0; held--) node.port.onmessage({ data: packet() }); node.port.onmessage({ data: packet() }); }
      due += 20;
    }
    node.process([], [output]);
    for (const value of output[0]) {
      if (value) started = true;
      quiet = value === 0 ? quiet + 1 : 0;
      if (started && quiet === 48) gaps++;
      if (started && quiet >= 48) silentMs += 1 / 48;
      largestStep = Math.max(largestStep, Math.abs(value - last));
      last = value;
    }
    delays.push(node.queued / 48);
  }
  const tail = delays.slice(Math.floor(delays.length / 2));
  return { gaps, silentMs, largestStep, meanDelayMs: tail.reduce((a, b) => a + b, 0) / tail.length };
}

test('an evenly arriving stream plays untouched and settles to a few milliseconds of delay', () => {
  const node = processor();
  const result = play(node, { seconds: 30 });
  assert.equal(result.gaps, 0);
  assert.equal(node.underruns, 0);
  assert.equal(node.stretchedFrames, 0);
  // The previous buffer kept at least 50 ms waiting here, about 65 ms on average.
  assert.ok(result.meanDelayMs < 35, `mean delay ${result.meanDelayMs}`);
});

test('between joins samples pass through bit for bit', () => {
  const node = processor();
  const value = n => Math.fround(((n * 7919) % 2000) / 2500 - 0.4);
  play(node, { seconds: 20, signal: value });
  const before = node.read, output = stereo();
  node.sinceJoin = 0;
  node.port.onmessage({ data: new Float32Array(1920) });
  node.process([], [output]);
  for (let n = 0; n < 128; n++) assert.equal(output[0][n], value(before + n));
});

test('a catch-up burst does not leave permanent audio delay', () => {
  const node = processor();
  const messages = [];
  node.port.postMessage = message => messages.push(message);
  const result = play(node, { seconds: 20, burstFrames: 12480 }); // 260 ms arrives at once, as after a helper stall
  assert.ok(node.trimmedFrames > 4800, `trimmed ${node.trimmedFrames}`);
  assert.ok(result.meanDelayMs < 35, `mean delay ${result.meanDelayMs}`);
  assert.equal(result.gaps, 0);
  assert.ok(messages.some(message => message.type === 'buffer' && Number.isFinite(message.queuedFrames) && Number.isFinite(message.targetFrames)));
  assert.ok(messages.filter(message => message.type === 'level').length > 300, 'the meters are fed twenty times a second');
});

test('stalls, as macOS delivers audio, are bridged without a gap', () => {
  // The very first long stall may surprise the buffer; from then on it knows what to expect.
  for (const [stallMs, allowed] of [[60, 0], [80, 0], [100, 1], [120, 1], [160, 1]]) {
    const node = processor();
    const result = play(node, { seconds: 60, stallEvery: 3, stallMs });
    assert.ok(result.gaps <= allowed, `${stallMs} ms stalls: ${result.gaps} gaps`);
    assert.ok(result.meanDelayMs < stallMs + 60, `${stallMs} ms stalls: mean delay ${result.meanDelayMs}`);
  }
});

test('an interruption nothing can cover fades out and back in instead of clicking', () => {
  const node = processor();
  const result = play(node, { seconds: 30, stallEvery: 10, stallMs: 500 });
  assert.ok(result.gaps >= 1 && result.gaps <= 2, `gaps ${result.gaps}`);
  assert.ok(result.silentMs < 950, `silent for ${result.silentMs} ms`);
  // A 220 Hz tone at 0.4 moves 0.0115 per sample. A hard stop or start could jump by 0.4.
  assert.ok(result.largestStep < 0.02, `largest sample step ${result.largestStep}`);
});

test('changing the delay while a tone plays is not audible as a click', () => {
  const node = processor();
  const result = play(node, { seconds: 40, stallEvery: 4, stallMs: 110, burstFrames: 9600 });
  assert.ok(node.trimmedFrames > 0 && node.stretchedFrames > 0);
  assert.ok(result.largestStep < 0.016, `largest sample step ${result.largestStep}`);
});

test('a capture clock that runs slightly fast or slow never adds up to delay or gaps', () => {
  for (const drift of [1.0003, 0.9997]) {
    const node = processor();
    const result = play(node, { seconds: 120, drift });
    assert.equal(result.gaps, 0);
    assert.ok(result.meanDelayMs < 40, `mean delay ${result.meanDelayMs}`);
  }
});
