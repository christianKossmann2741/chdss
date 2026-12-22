const STOPPED_AFTER = 1500;

/**
 * Keeps the audio clock running. The studio never plays what it captures, yet its audio context runs
 * on the default output device, which gives it a real-time thread (a context without a device runs on
 * an ordinary timer and stutters on a busy computer). The price: when that device disappears, or
 * another program takes it over exclusively, the clock stops and viewers would hear nothing for the
 * rest of the broadcast. Only then does the context continue without a device.
 */
export class ClockGuard {
  #context;
  #trace;
  #time = -1;
  #since = 0;
  #timer;
  constructor(context, { trace = () => {}, now = () => performance.now(), interval = 500 } = {}) {
    this.#context = context;
    this.#trace = trace;
    this.now = now;
    this.#timer = setInterval(() => { void this.check(); }, interval);
    this.#timer.unref?.();
  }
  async check() {
    const context = this.#context, now = this.now();
    if (context.currentTime !== this.#time) { this.#time = context.currentTime; this.#since = now; return false; }
    if (now - this.#since < STOPPED_AFTER || context.state === 'closed') return false;
    this.#since = now; // The next attempt waits as long again.
    this.#trace(`audio clock stopped (${context.state}): continuing without the output device`);
    try { await context.setSinkId?.({ type: 'none' }); } catch (error) { this.#trace(`the output device could not be released: ${error.message}`); }
    try { await context.resume(); } catch { /* The next check tries again. */ }
    return true;
  }
  stop() { clearInterval(this.#timer); }
}

/** Receives the audio port the main process opens for a capture (forwarded by the preload script). */
export function listenForPorts(callback, target = globalThis) {
  const listener = event => {
    if (event.source === target && event.data?.chdss === 'audio-port' && event.ports?.[0]) callback(event.data.captureId, event.ports[0]);
  };
  target.addEventListener('message', listener);
  return () => target.removeEventListener('message', listener);
}

export class FilteredAudio {
  constructor(bridge, { contextFactory = () => new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' }), nodeFactory = context => new AudioWorkletNode(context, 'chdss-filtered-audio', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] }), ports = listenForPorts, onFailure = () => {}, onBuffer = () => {}, onLevel = () => {}, onStatus = () => {}, onTrace = () => {} } = {}) {
    this.bridge = bridge;
    this.contextFactory = contextFactory;
    this.nodeFactory = nodeFactory;
    this.ports = ports;
    this.onFailure = onFailure;
    this.onBuffer = onBuffer;
    this.onLevel = onLevel; // The loudest sample of each twentieth of a second.
    this.onStatus = onStatus;
    this.onTrace = onTrace; // Diagnostics build: steps of the audio path, as text.
    this.closed = false;
    this.earlyFailures = new Map();
    this.earlyPorts = new Map();
  }

  async start(sourceId) {
    if (this.closed || this.context) throw new Error('Audio capture has already started or stopped.');
    try {
      this.context = this.contextFactory();
      // A context that is suspended or interrupted renders nothing: viewers then hear silence although
      // capture is healthy.
      this.context.onstatechange = () => { if (!this.closed) this.onTrace(`audio context is now ${this.context.state}`); };
      await this.context.resume();
      this.onTrace(`audio context ${this.context.state}: ${this.context.sampleRate} Hz, base latency ${Math.round((this.context.baseLatency ?? 0) * 1000)} ms, output latency ${Math.round((this.context.outputLatency ?? 0) * 1000)} ms`);
      this.guard = new ClockGuard(this.context, { trace: this.onTrace });
      if (this.context.sampleRate !== 48000) throw new Error('Filtered audio requires a 48 kHz audio context.');
      await this.context.audioWorklet.addModule('./audio-worklet.js');
      if (this.closed) throw new Error('Audio capture cancelled.');
      this.node = this.nodeFactory(this.context);
      this.destination = this.context.createMediaStreamDestination();
      this.node.connect(this.destination); // Never connect to local speakers.
      this.node.port.onmessage = event => {
        if (this.closed) return;
        const data = event.data;
        if (data?.type === 'level') this.onLevel(data.peak);
        if (data?.type === 'buffer' && Number.isFinite(data.queuedFrames)) this.onBuffer({ ms: Math.round(data.queuedFrames / 48), trimmedMs: Math.round(data.trimmedFrames / 48), stretchedMs: Math.round((data.stretchedFrames ?? 0) / 48), targetMs: Math.round((data.targetFrames ?? 0) / 48), underruns: data.underruns ?? 0, receivedFrames: data.receivedFrames ?? 0, peak: data.peak ?? 0 });
      };
      this.node.onprocessorerror = () => {
        if (this.closed) return;
        const message = 'The filtered audio processor stopped. Restart sharing.';
        if (!this.captureId) this.processorFailure = message;
        else this.onFailure(message);
      };
      // Audio does not pass through this page: its port goes on to the audio thread as it is.
      this.removePorts = this.ports((captureId, port) => {
        if (this.closed) port.close();
        else if (!this.captureId) { if (this.earlyPorts.size < 8) this.earlyPorts.set(captureId, port); }
        else if (captureId === this.captureId) this.connect(port);
        else port.close();
      });
      this.removeFailure = this.bridge.onAudioFailure(packet => {
        if (this.closed) return;
        if (!this.captureId) {
          if (this.earlyFailures.size < 8) this.earlyFailures.set(packet.captureId, packet.message);
        } else if (packet.captureId === this.captureId) this.onFailure(packet.message);
      });
      // The helper recovers from capture hiccups by itself; this only reports that it is doing so.
      this.removeStatus = this.bridge.onAudioStatus?.(packet => {
        if (!this.closed && this.captureId && packet.captureId === this.captureId) this.onStatus({ state: packet.state, message: packet.message });
      });
      const ready = await this.bridge.startAudio(sourceId);
      if (this.closed) throw new Error('Audio capture cancelled.');
      this.captureId = ready.captureId;
      const failure = this.earlyFailures.get(this.captureId) ?? this.processorFailure;
      this.earlyFailures.clear();
      if (failure) throw new Error(failure);
      for (const [captureId, port] of this.earlyPorts) { if (captureId === this.captureId) this.connect(port); else port.close(); }
      this.earlyPorts.clear();
      return { track: this.destination.stream.getAudioTracks()[0], scope: ready.scope };
    } catch (error) { await this.stop(); throw error; }
  }

  connect(port) { this.node.port.postMessage({ type: 'source', port }, [port]); }

  /** Level messages drive the studio's meters; nobody needs them while the studio is out of sight. */
  setLevels(on) { if (!this.closed) this.node?.port.postMessage({ type: 'levels', on }); }

  /** Diagnostics build: whether the audio clock is running. */
  get clock() { return { state: this.context?.state ?? 'closed', time: this.context?.currentTime ?? 0 }; }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    this.captureId = null;
    this.guard?.stop();
    this.removePorts?.();
    this.removeFailure?.();
    this.removeStatus?.();
    for (const port of this.earlyPorts.values()) port.close();
    this.earlyPorts.clear();
    this.destination?.stream.getAudioTracks().forEach(track => track.stop());
    if (this.node) { this.node.onprocessorerror = null; this.node.port.postMessage({ type: 'stop' }); }
    this.node?.disconnect();
    await Promise.allSettled([this.bridge.stopAudio(), this.context?.close()]);
  }
}
