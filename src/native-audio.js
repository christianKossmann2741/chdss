import { spawn as spawnProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export function audioHelperPath({ packaged = false, resourcesPath, platform = process.platform, arch = process.arch } = {}) {
  const executable = platform === 'win32' ? 'chdss-audio.exe' : 'chdss-audio';
  return packaged ? join(resourcesPath, 'native', executable) : fileURLToPath(new URL(`../native/bin/${platform}-${arch}/${executable}`, import.meta.url));
}

/** Audio is passed on in steps of 10 ms: the Windows helper's own block size, half of a macOS buffer. */
const PACKET_BYTES = 480 * 2 * 4;

const cancelled = () => new Error('Audio capture startup cancelled.');

/**
 * Native helpers are the only audio source. Never fall back to mixed loopback.
 *
 * A helper that dies mid-share is relaunched with the same source and the same filtering policy, so a
 * hiccup in the OS capture service costs a moment of silence rather than the whole broadcast. Only
 * failures the helper marks as final (a `code`: the shared window closed, permission was revoked…)
 * or repeated crashes end the capture.
 *
 * `trace` events describe each step (launch, readiness, the helper's own diagnostic lines, exit) for
 * the diagnostics build's session log; nobody listens otherwise. `helperArguments` are appended to the
 * helper's command line (`--diagnostics` makes the Windows helper report what it does).
 */
export class NativeAudioCapture extends EventEmitter {
  constructor({ spawn = spawnProcess, helperPath = audioHelperPath(), startupTimeout = 15_000, restartLimit = 4, restartWindow = 60_000, restartDelay = 300, helperArguments = [] } = {}) {
    super();
    this.spawn = spawn;
    this.helperPath = helperPath;
    this.helperArguments = helperArguments;
    this.startupTimeout = startupTimeout;
    this.restartLimit = restartLimit;
    this.restartWindow = restartWindow;
    this.restartDelay = restartDelay;
    this.generation = 0;
    this.child = null;
    this.cancelStart = null;
    this.closing = Promise.resolve();
  }

  async start(sourceId) {
    if (typeof sourceId !== 'string' || !/^(window|screen):\d+:\d+$/.test(sourceId)) throw new Error('Invalid screen or window source identifier.');
    const generation = ++this.generation;
    await this.closeChild();
    if (generation !== this.generation) throw cancelled();
    const session = { generation, sourceId, captureId: randomUUID(), scope: null, restarts: [] };
    const ready = await this.launch(session);
    session.scope = ready.scope;
    return { captureId: session.captureId, sampleRate: 48000, channels: 2, scope: ready.scope };
  }

  /** Spawns one helper for the session. Resolves when it is ready; later losses go to `lost`. */
  launch(session) {
    const { captureId } = session;
    const trace = message => this.emit('trace', { captureId, message });
    const launched = Date.now();
    let child;
    try { child = this.spawn(this.helperPath, ['--source', session.sourceId, ...this.helperArguments], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch (error) { trace(`helper could not be launched: ${error.message}`); return Promise.reject(new Error(`Filtered system audio could not start: ${error.message}`)); }
    this.child = child;
    trace(`helper launched (pid ${child.pid ?? 'unknown'}) for ${session.sourceId}${this.helperArguments.length ? ` with ${this.helperArguments.join(' ')}` : ''}`);
    // Reported for every helper, also one that was stopped on purpose or replaced.
    child.once('exit', (code, signal) => trace(`helper exited (pid ${child.pid ?? 'unknown'}, ${signal ?? `code ${code}`}) after ${((Date.now() - launched) / 1000).toFixed(1)} s`));
    return new Promise((resolve, reject) => {
      let ready = false;
      let settled = false;
      let failed = false;
      let pending = Buffer.alloc(0);
      let status = '';
      const current = () => session.generation === this.generation && this.child === child;
      const fail = error => {
        if (failed) return;
        failed = true;
        clearTimeout(deadline);
        const wasCurrent = current();
        if (wasCurrent) this.cancelStart = null;
        if (!settled) {
          settled = true;
          // Startup failed: the caller decides what happens next. Make sure this helper is gone.
          if (wasCurrent) void this.closeChild();
          reject(error);
        } else if (wasCurrent) this.lost(session, error);
      };
      const deadline = setTimeout(() => fail(new Error('Filtered system audio timed out. Check recording permission and restart CHDSS.')), this.startupTimeout);
      this.cancelStart = () => fail(cancelled());
      child.once('error', error => fail(Object.assign(new Error(`Filtered system audio helper unavailable: ${error.message}. Reinstall this build; unfiltered audio will not be used.`), { final: true })));
      child.once('exit', (code, signal) => {
        if (current()) fail(new Error(`Filtered system audio stopped unexpectedly (${signal ?? code}).`));
      });
      child.stdin.on('error', () => {});
      child.stderr.on('data', chunk => {
        if (!current() || failed) return;
        status += chunk.toString('utf8');
        if (status.length > 65_536) { fail(new Error('Invalid audio helper status.')); return; }
        let end;
        while ((end = status.indexOf('\n')) >= 0) {
          const line = status.slice(0, end); status = status.slice(end + 1);
          let message;
          try { message = JSON.parse(line); } catch { if (line.trim()) trace(`helper stderr: ${line.trim().slice(0, 500)}`); continue; /* OS diagnostics are not audio. */ }
          if (message?.type === 'log') { trace(`helper: ${String(message.message ?? '').slice(0, 2000)}`); continue; }
          if (message?.type === 'error') {
            trace(`helper error: ${String(message.message ?? '').slice(0, 500)}${typeof message.code === 'string' && message.code ? ` [${message.code.slice(0, 64)}]` : ''}`);
            const error = new Error(String(message.message ?? 'Native audio filtering failed.').slice(0, 4096));
            // A coded error is the helper's verdict that retrying cannot help.
            if (typeof message.code === 'string' && message.code) { error.final = true; error.code = message.code.slice(0, 64); }
            fail(error);
            return;
          }
          if (message?.type === 'status' && ready && ['recovering', 'live', 'admitted'].includes(message.state)) {
            this.emit('status', { captureId, state: message.state, message: typeof message.message === 'string' ? message.message.slice(0, 512) : '' });
          }
          if (message?.type === 'ready' && !ready) {
            if (message.sampleRate !== 48000 || message.channels !== 2 || !['application', 'display'].includes(message.scope)) { fail(Object.assign(new Error('Unsupported native audio format or capture scope.'), { final: true })); return; }
            ready = true; settled = true;
            clearTimeout(deadline);
            this.cancelStart = null;
            trace(`helper ready after ${Date.now() - launched} ms: ${message.scope} audio`);
            resolve({ scope: message.scope });
          }
        }
      });
      child.stdout.on('data', chunk => {
        if (!current() || failed || !ready) return;
        // Chunks may split a float or contain many packets.
        const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let offset = 0;
        while (offset + PACKET_BYTES <= bytes.length) {
          const samples = new Uint8Array(PACKET_BYTES); // Its own memory: only this packet is sent on.
          samples.set(bytes.subarray(offset, offset + PACKET_BYTES));
          this.emit('data', { captureId, samples });
          offset += PACKET_BYTES;
        }
        pending = Buffer.from(bytes.subarray(offset));
      });
    });
  }

  /** A running capture was lost. Relaunch it unless the loss is final or keeps repeating. */
  lost(session, error) {
    if (session.generation !== this.generation) return;
    const now = Date.now();
    session.restarts = session.restarts.filter(time => now - time < this.restartWindow);
    if (error.final || session.restarts.length >= this.restartLimit) {
      this.emit('failure', { captureId: session.captureId, message: error.message, code: error.code });
      void this.stop();
      return;
    }
    session.restarts.push(now);
    this.emit('status', { captureId: session.captureId, state: 'recovering', message: error.message });
    const delay = this.restartDelay * 2 ** (session.restarts.length - 1);
    this.emit('trace', { captureId: session.captureId, message: `relaunching the helper in ${delay} ms (attempt ${session.restarts.length} of ${this.restartLimit} within ${this.restartWindow / 1000} s): ${error.message}` });
    void this.relaunch(session, delay);
  }

  async relaunch(session, delay) {
    await this.closeChild();
    await new Promise(resolve => setTimeout(resolve, delay));
    if (session.generation !== this.generation) return;
    try {
      const ready = await this.launch(session);
      if (session.generation !== this.generation) return;
      // The same source can never come back with a broader scope.
      if (ready.scope !== session.scope) throw Object.assign(new Error('Filtered audio returned with a different capture scope.'), { final: true });
      this.emit('status', { captureId: session.captureId, state: 'live', message: '' });
    } catch (error) {
      this.lost(session, error);
    }
  }

  async closeChild() {
    const child = this.child;
    this.child = null;
    const cancel = this.cancelStart;
    this.cancelStart = null;
    cancel?.();
    if (!child || child.exitCode !== null || child.signalCode !== null) return this.closing;
    this.closing = this.closing.then(() => new Promise(resolve => {
      const deadline = setTimeout(() => { if (!child.kill('SIGKILL')) resolve(); }, 1500);
      child.once('close', () => { clearTimeout(deadline); resolve(); });
      child.stdin.end();
    }));
    return this.closing;
  }

  async stop() {
    this.generation++;
    await this.closeChild();
  }
}
