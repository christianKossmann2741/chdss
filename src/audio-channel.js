/**
 * Carries captured audio from this process straight to the studio's audio thread.
 *
 * Audio used to travel main process -> studio page -> audio thread, so whatever kept the page busy
 * (a redraw, garbage collection, a dropdown) also held up the sound. A message port that the page
 * hands on to its audio worklet skips the page altogether.
 *
 * The worklet acknowledges every packet. When it stops doing so, packets are dropped rather than
 * queued: late audio is worthless, and memory must not grow behind a stopped consumer.
 */
export class AudioChannel {
  #port;
  #waiting = 0;
  #limit;
  dropped = 0;

  constructor(port, { limit = 40 } = {}) {
    this.#port = port;
    this.#limit = limit;
    port.on('message', () => { this.#waiting = Math.max(0, this.#waiting - 1); });
    port.on('close', () => { this.#port = null; });
    port.start();
  }

  /** Returns false when the packet was dropped. */
  send(samples) {
    if (!this.#port) return false;
    if (this.#waiting >= this.#limit) { this.dropped++; return false; }
    this.#waiting++;
    this.#port.postMessage(samples);
    return true;
  }

  close() {
    const port = this.#port;
    this.#port = null;
    port?.close();
  }
}
