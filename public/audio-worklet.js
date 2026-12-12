class FilteredAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 14400; // Bound accumulated delay to 300 ms.
    this.floor = 2400; // Smallest steady-state cushion: 50 ms absorbs ordinary IPC jitter.
    this.ceiling = 7200; // Largest cushion: 150 ms.
    this.margin = 480; // Kept on top of the longest recent wait: 10 ms.
    this.fade = 240; // A trim is crossfaded over 5 ms so it is not heard as a click.
    this.window = 24000; // Re-evaluate the cushion every 500 ms of output.
    this.sinceArrival = 0; // Output rendered since the last packet arrived.
    this.worstGap = 0; // Longest wait for a packet during this window.
    // Slowly fading memory of the longest waits. It starts generous: beginning with a cushion that is
    // too small costs a dropout, beginning with one that is too large costs nothing audible.
    this.jitter = 4800;
    this.target = this.jitter + this.margin; // Current cushion; follows how unevenly audio really arrives.
    this.received = false;
    this.ring = new Float32Array(this.capacity * 2);
    this.readFrame = 0;
    this.writeFrame = 0;
    this.queuedFrames = 0;
    this.buffering = true;
    this.windowFrames = 0;
    this.windowMin = Infinity;
    this.trimmedFrames = 0;
    this.underruns = 0;
    this.fadeFrame = 0; // Where the audio skipped by a trim continues, while it fades out.
    this.fadeLeft = 0;
    this.receivedFrames = 0; // Since the last report: what arrived, and the loudest sample played.
    this.peak = 0;
    this.port.onmessage = event => {
      const pcm = event.data;
      if (!(pcm instanceof Float32Array) || pcm.length % 2 || pcm.length > 19200) return;
      this.receivedFrames += pcm.length / 2;
      if (this.received) this.worstGap = Math.max(this.worstGap, Math.min(this.sinceArrival, this.ceiling));
      this.received = true;
      this.sinceArrival = 0;
      for (let i = 0; i < pcm.length; i += 2) {
        if (this.queuedFrames === this.capacity) {
          this.readFrame = (this.readFrame + 1) % this.capacity;
          this.queuedFrames--;
        }
        for (let channel = 0; channel < 2; channel++) {
          const sample = pcm[i + channel];
          this.ring[this.writeFrame * 2 + channel] = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
        }
        this.writeFrame = (this.writeFrame + 1) % this.capacity;
        this.queuedFrames++;
      }
    };
  }

  /**
   * A burst (helper catch-up, IPC hiccup) leaves extra audio queued forever, because input
   * and output run at the same rate. If the queue never dipped below the cushion for a whole
   * window, that excess is pure delay: drop it once so audio returns to near real time.
   *
   * The cushion itself has to cover the longest wait between packets. macOS hands captured audio
   * over in bursts: every few seconds nothing arrives for 60 to 100 ms. A fixed 50 ms cushion ran
   * dry on each of those (an audible dropout several times a minute). The cushion now follows the
   * longest recent wait, between 50 and 150 ms, and relaxes by 2 ms per second when arrivals are
   * even again.
   */
  trim(rendered) {
    this.windowMin = Math.min(this.windowMin, this.queuedFrames);
    this.windowFrames += rendered;
    if (this.windowFrames < this.window) return;
    this.jitter = Math.max(this.worstGap, this.jitter - 48);
    this.worstGap = 0;
    this.target = Math.min(this.ceiling, Math.max(this.floor, this.jitter + this.margin));
    const excess = this.windowMin - this.target;
    if (excess >= 480) {
      // Keep reading the skipped audio for a few milliseconds while the new position fades in.
      this.fadeFrame = this.readFrame;
      this.fadeLeft = Math.min(this.fade, excess);
      this.readFrame = (this.readFrame + excess) % this.capacity;
      this.queuedFrames -= excess;
      this.trimmedFrames += excess;
    }
    this.port.postMessage?.({ type: 'buffer', queuedFrames: this.queuedFrames, trimmedFrames: this.trimmedFrames, targetFrames: this.target, underruns: this.underruns, receivedFrames: this.receivedFrames, peak: this.peak });
    this.receivedFrames = 0;
    this.peak = 0;
    this.windowFrames = 0;
    this.windowMin = Infinity;
  }

  process(_inputs, outputs) {
    const channels = outputs[0];
    if (!channels?.length) return true;
    channels.forEach(channel => channel.fill(0));
    this.sinceArrival += channels[0].length;
    // Start, and restart after running dry, with the whole cushion: resuming on less only invites
    // the next dropout.
    if (this.buffering && this.queuedFrames < this.target) return true;
    this.buffering = false;
    this.trim(channels[0].length);
    for (let frame = 0; frame < channels[0].length; frame++) {
      if (!this.queuedFrames) { this.buffering = true; this.windowMin = 0; this.fadeLeft = 0; this.underruns++; break; }
      const old = this.fadeLeft / this.fade;
      for (let channel = 0; channel < channels.length; channel++) {
        const index = Math.min(channel, 1);
        let sample = this.ring[this.readFrame * 2 + index];
        if (this.fadeLeft) sample = sample * (1 - old) + this.ring[this.fadeFrame * 2 + index] * old;
        channels[channel][frame] = sample;
        const level = sample < 0 ? -sample : sample;
        if (level > this.peak) this.peak = level;
      }
      if (this.fadeLeft) { this.fadeFrame = (this.fadeFrame + 1) % this.capacity; this.fadeLeft--; }
      this.readFrame = (this.readFrame + 1) % this.capacity;
      this.queuedFrames--;
    }
    return true;
  }
}
registerProcessor('chdss-filtered-audio', FilteredAudioProcessor);
