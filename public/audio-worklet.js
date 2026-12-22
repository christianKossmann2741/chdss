/**
 * Turns unevenly delivered capture audio into a continuous track with as little delay as possible.
 *
 * Captured audio normally arrives like clockwork, but operating systems stall: macOS regularly hands
 * over nothing for 50 to 300 ms and then everything at once. A fixed cushion is either too large all
 * of the time or too small some of the time. This buffer instead changes its delay while it plays:
 *
 * - When packets stop coming it plays a little slower, and when it is about to run dry it repeats a
 *   few milliseconds, always joined where the waveform matches itself. A short stall becomes a
 *   slightly longer note instead of a gap, and the delay that adds is the cushion the stall needed.
 * - Delay that has gone unused for a few seconds is removed the same way.
 *
 * Between those joins samples pass through untouched. Positions are absolute frame counts; the ring
 * keeps some audio behind the read position, because repeating means reading it again.
 */
const FADE = 240; // 5 ms: length of every crossfade, and what must be left to be able to repeat.
const MASK = 32767; // The ring holds 32768 frames (683 ms).
const SECOND = 48000;

class FilteredAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.limit = 14400; // Never more than 300 ms of delay: beyond that the oldest audio is dropped.
    this.initial = 2880; // Start with 60 ms; it shrinks or grows from there within seconds.
    this.reserve = 480; // What should still be queued at the worst moment: 10 ms.
    this.hold = 6; // Seconds without a stall before the delay it needed is given up.
    this.worst = 5760; // After a stall nothing could cover, resume with at most this delay: 120 ms.
    this.patience = 1920; // Packets come every 10 to 21 ms; nothing for 40 ms is a stall.
    this.comfortable = 4800; // With this much queued (100 ms) a stall needs no reaction yet.
    this.ring = new Float32Array((MASK + 1) * 2);
    this.read = 0;
    this.write = 0;
    this.playing = false;
    this.gain = 0;
    this.starved = 0; // Audio made up by repeating since the last packet arrived.
    this.waited = 0; // Time since the last packet arrived.
    this.old = 0; // The position a join fades out from.
    this.fadeLeft = 0;
    this.likeness = 1;
    this.sinceJoin = 0;
    this.lows = []; // The fewest frames that were queued, per second, newest last.
    this.low = Infinity;
    this.lowFrames = 0;
    this.trimmedFrames = 0;
    this.stretchedFrames = 0;
    this.underruns = 0;
    this.receivedFrames = 0; // Since the last report: what arrived, and the loudest sample played.
    this.peak = 0;
    this.levels = true;
    this.levelPeak = 0;
    this.levelFrames = 0;
    this.reportFrames = 0;
    this.port.onmessage = event => this.control(event.data);
  }

  get queued() { return this.write - this.read; }

  control(message) {
    if (message instanceof Float32Array) this.push(message);
    else if (message?.type === 'levels') this.levels = message.on === true;
    // Audio comes straight from the main process: the studio's own thread can be busy without it
    // being heard. Every packet is acknowledged so that a stopped consumer cannot pile up memory.
    else if (message?.type === 'source' && message.port) {
      this.source?.close();
      const source = this.source = message.port;
      source.onmessage = event => {
        source.postMessage(1);
        const data = event.data;
        if (data instanceof Float32Array) this.push(data);
        else if (data instanceof Uint8Array && data.byteLength % 8 === 0) this.push(new Float32Array(data.byteOffset % 4 ? data.slice().buffer : data.buffer, data.byteOffset % 4 ? 0 : data.byteOffset, data.byteLength / 4));
      };
    } else if (message?.type === 'stop') { this.source?.close(); this.source = null; this.stopped = true; }
  }

  push(pcm) {
    if (pcm.length % 2 || pcm.length > 19200) return;
    const { ring } = this;
    let at = (this.write & MASK) * 2;
    for (let i = 0; i < pcm.length; i++) {
      const sample = pcm[i];
      ring[at] = sample >= -1 && sample <= 1 ? sample : sample > 1 ? 1 : sample < -1 ? -1 : 0; // NaN becomes silence.
      at = (at + 1) & (MASK * 2 + 1);
    }
    const frames = pcm.length / 2;
    this.write += frames;
    this.receivedFrames += frames;
    this.starved = 0;
    this.waited = 0;
    if (this.queued > this.limit) {
      const excess = this.queued - this.limit;
      this.trimmedFrames += excess;
      if (this.playing) { this.old = this.read; this.fadeLeft = FADE; this.likeness = 0; }
      this.read += excess;
    }
  }

  /**
   * The distance between `shortest` and `longest` at which the audio around the read position looks
   * most like itself, searched ahead (sign 1) or behind (sign -1). Every fourth sample is enough to
   * find it; the neighbours of the best match are then compared more closely.
   */
  match(sign, shortest, longest) {
    const { ring, read } = this;
    const compare = (distance, step) => {
      let product = 0, here = 1e-9, there = 1e-9;
      for (let i = 0; i < FADE; i += step) {
        const a = ((read + i) & MASK) * 2, b = ((read + i + sign * distance) & MASK) * 2;
        const x = ring[a] + ring[a + 1], y = ring[b] + ring[b + 1];
        product += x * y; here += x * x; there += y * y;
      }
      return product / Math.sqrt(here * there);
    };
    let best = longest, likeness = -2;
    for (let distance = shortest; distance <= longest; distance += 4) {
      const found = compare(distance, 4);
      if (found > likeness) { likeness = found; best = distance; }
    }
    likeness = -2;
    const around = best;
    for (let distance = Math.max(shortest, around - 3); distance <= Math.min(longest, around + 3); distance++) {
      const found = compare(distance, 2);
      if (found > likeness) { likeness = found; best = distance; }
    }
    return { distance: best, likeness };
  }

  quiet(from, frames) {
    for (let i = 0; i < frames; i += 3) {
      const at = ((from + i) & MASK) * 2;
      if (Math.abs(this.ring[at]) > 1e-4 || Math.abs(this.ring[at + 1]) > 1e-4) return false;
    }
    return true;
  }

  /** Moves the read position by `frames` (negative repeats audio) behind a crossfade. */
  join(frames, likeness) {
    this.old = this.read;
    this.read += frames;
    this.fadeLeft = FADE;
    this.likeness = Math.max(0, Math.min(1, likeness));
    this.sinceJoin = 0;
    // The recorded lows describe the delay before the join.
    for (let i = 0; i < this.lows.length; i++) this.lows[i] -= frames;
    this.low -= frames;
  }

  /** Plays a few milliseconds that already played once more. Returns how many frames that was. */
  stretch() {
    const { distance, likeness } = this.match(-1, 256, 720);
    this.stretchedFrames += distance;
    this.join(-distance, likeness);
    return distance;
  }

  /** Gives up delay that nothing has needed for `hold` seconds, a few milliseconds at a time. */
  shrink() {
    if (this.lows.length < this.hold) return;
    const excess = Math.min(this.low, ...this.lows) - this.reserve;
    if (excess < 144 || this.sinceJoin < (excess > 2400 ? 4800 : 12000)) return;
    // Nobody can hear silence getting shorter.
    if (this.quiet(this.read, Math.min(this.queued, excess + FADE))) { this.trimmedFrames += excess; this.join(excess, 1); return; }
    const { distance, likeness } = this.match(1, 144, Math.min(720, excess));
    this.trimmedFrames += distance;
    this.join(distance, likeness);
  }

  /** Remembers how close the queue came to running dry. */
  remember(frames) {
    this.low = Math.min(this.low, this.queued);
    this.lowFrames += frames;
    if (this.lowFrames < SECOND) return;
    this.lows.push(this.low);
    if (this.lows.length > this.hold) this.lows.shift();
    this.low = Infinity;
    this.lowFrames = 0;
  }

  report(frames) {
    this.reportFrames += frames;
    this.levelFrames += frames;
    if (this.levelFrames >= 2400) {
      if (this.levels) this.port.postMessage?.({ type: 'level', peak: this.levelPeak });
      this.levelPeak = 0;
      this.levelFrames = 0;
    }
    if (this.reportFrames < 24000) return;
    const low = Math.min(this.low, ...this.lows);
    this.port.postMessage?.({ type: 'buffer', queuedFrames: this.queued, trimmedFrames: this.trimmedFrames, stretchedFrames: this.stretchedFrames, targetFrames: Number.isFinite(low) ? Math.max(0, this.queued - low + this.reserve) : this.initial, underruns: this.underruns, receivedFrames: this.receivedFrames, peak: this.peak });
    this.receivedFrames = 0;
    this.peak = 0;
    this.reportFrames = 0;
  }

  process(_inputs, outputs) {
    const channels = outputs[0];
    if (this.stopped) return false;
    if (!channels?.length) return true;
    const left = channels[0], right = channels[1] ?? channels[0], frames = left.length;
    if (!this.playing) {
      // Nothing is audible, so the position can be chosen freely: what a stall left behind is
      // skipped down to the delay that recent stalls called for.
      if (this.queued >= this.initial || (this.lows.length && this.queued >= 1920)) {
        const worst = this.lows.length ? this.worst : this.initial;
        if (this.queued > worst) { this.trimmedFrames += this.queued - worst; this.read = this.write - worst; }
        this.playing = true;
        this.gain = 0;
        this.fadeLeft = 0;
      } else { left.fill(0); right.fill(0); this.report(frames); return true; }
    }
    this.sinceJoin += frames;
    this.waited += frames;
    if (!this.fadeLeft) {
      if (this.queued < frames + FADE) { // About to run dry.
        if (!this.starved) this.underruns++;
        this.starved += this.stretch();
      } else if (this.waited > this.patience && this.queued < this.comfortable) {
        if (this.sinceJoin >= 1440) this.stretch(); // A stall has begun: make what is queued last longer.
      } else this.shrink();
    }

    // Repetition is only pleasant for a moment: after 20 ms without new audio it fades out.
    const goal = this.starved > 960 ? 0 : 1;
    const slope = goal ? 1 / FADE : -1 / 1440;
    const { ring } = this;
    let { read, old, fadeLeft, gain, levelPeak } = this;
    for (let frame = 0; frame < frames; frame++) {
      const at = (read & MASK) * 2;
      let l = ring[at], r = ring[at + 1];
      if (fadeLeft) {
        const from = (old & MASK) * 2, a = fadeLeft / FADE, b = 1 - a;
        // Two unrelated sounds lose level in the middle of a crossfade; two alike do not.
        const even = 1 / Math.sqrt(a * a + b * b + 2 * a * b * this.likeness);
        l = (l * b + ring[from] * a) * even;
        r = (r * b + ring[from + 1] * a) * even;
        old++;
        fadeLeft--;
      }
      if (gain !== goal) gain = goal ? Math.min(1, gain + slope) : Math.max(0, gain + slope);
      if (gain !== 1) { l *= gain; r *= gain; }
      left[frame] = l;
      right[frame] = r;
      const level = Math.max(l < 0 ? -l : l, r < 0 ? -r : r);
      if (level > levelPeak) levelPeak = level;
      read++;
    }
    this.read = read; this.old = old; this.fadeLeft = fadeLeft; this.gain = gain; this.levelPeak = levelPeak;
    if (levelPeak > this.peak) this.peak = levelPeak;
    if (!gain && !goal) this.playing = false; // Faded out: wait for the stall to end.
    this.remember(frames);
    this.report(frames);
    return true;
  }
}
registerProcessor('chdss-filtered-audio', FilteredAudioProcessor);
