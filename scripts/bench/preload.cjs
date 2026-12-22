// Runs inside the real studio and viewer pages (scripts/bench-latency.js). The studio gets a synthetic
// screen instead of a captured one; the viewer measures how old every picture and sound pulse is.
const { ipcRenderer } = require('electron');
const { role, measure, scene, width, height, fps, compareEvery, sceneSource } = JSON.parse(process.argv.find(value => value.startsWith('--bench=')).slice('--bench='.length));
const load = source => { const script = document.createElement('script'); script.textContent = source; document.head.append(script); };
const moduleUrl = source => URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));

const Native = window.RTCPeerConnection;
window.benchPeers = [];
window.RTCPeerConnection = function (...values) { const peer = new Native(...values); window.benchPeers.push(peer); return peer; };
window.RTCPeerConnection.prototype = Native.prototype;
window.addEventListener('DOMContentLoaded', () => load(sceneSource));

if (role === 'studio') {
  window.chdss = {
    details: async () => ({ hostToken: 'bench-host', viewerUrls: [`${location.origin}/#bench-viewer`], platform: process.platform, screenPermission: 'granted', version: 'bench' }),
    sources: async () => [{ id: 'screen:0:0', name: 'Benchmark' }], selectSource: async () => {}, setSharing: async () => {}, copy: async () => {}, openPermissions: async () => {},
    onCommand: () => () => {}, onAudioFailure: () => () => {}, onAudioStatus: () => () => {}, log: () => {}, createRelay: async () => { throw new Error('Not used'); }, endRelay: async () => {},
    startAudio: () => ipcRenderer.invoke('bench:audio-start'), stopAudio: () => ipcRenderer.invoke('bench:audio-stop'),
    // Versions up to 3.0.6 received audio on the page.
    onAudio: callback => { const listener = (_event, packet) => { ipcRenderer.send('bench:audio-ack'); callback(packet); }; ipcRenderer.on('bench:audio', listener); return () => ipcRenderer.removeListener('bench:audio', listener); }
  };
  ipcRenderer.on('bench:audio-port', (event, packet) => window.postMessage({ chdss: 'audio-port', captureId: packet.captureId }, location.origin, event.ports));
  window.addEventListener('DOMContentLoaded', () => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      // Like a captured screen, the picture is made outside the studio's own thread.
      const worker = new Worker(moduleUrl(`${sceneSource};onmessage = ({ data }) => {
        const canvas = new OffscreenCanvas(data.width, data.height), context = canvas.getContext('2d', { alpha: false }), writer = data.writable.getWriter(), began = performance.now(); let n = 0;
        const tick = () => {
          n = Math.max(n, Math.floor((performance.now() - began) / 1000 * data.fps));
          BenchScene.draw(context, n, data.width, data.height, data.scene, Date.now() >>> 0, data.fps);
          writer.write(new VideoFrame(canvas, { timestamp: performance.now() * 1000 })).catch(() => {});
          n++; setTimeout(tick, Math.max(0, began + n * 1000 / data.fps - performance.now()));
        }; tick(); };`));
      const track = new MediaStreamTrackGenerator({ kind: 'video' });
      worker.postMessage({ writable: track.writable, width, height, fps, scene }, [track.writable]);
      track.getSettings = () => ({ width, height, frameRate: fps });
      const stop = track.stop.bind(track); track.stop = () => { worker.terminate(); stop(); };
      return new MediaStream([track]);
    };
  });
}

if (role === 'viewer') {
  const result = window.benchResult = { opened: Date.now(), first: null, video: [], audio: [], sharpness: [], error: null };
  const watched = new WeakSet();
  if (measure) setInterval(() => {
    for (const peer of window.benchPeers) if (peer.connectionState === 'connected') for (const { track } of peer.getReceivers()) {
      if (!track || watched.has(track)) continue;
      watched.add(track);
      (track.kind === 'video' ? watchVideo : watchAudio)(track.clone()).catch(error => { result.error = String(error); });
    }
  }, 20);
  const watchVideo = async track => {
    // Only the newest frame is kept: a measurement that falls behind must not look like latency.
    const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
    let last = -1, canvas;
    for (let count = 0; ;) {
      const { value: frame, done } = await reader.read();
      if (done) return;
      const at = Date.now();
      result.first ??= at;
      const scale = frame.displayWidth / width, cell = BenchScene.CELL * scale;
      const columns = Math.ceil(16 * cell) * 2, rows = Math.ceil(cell) * 2;
      let bright;
      if (/^(I420|NV12)/.test(frame.format ?? '')) { // Brightness comes first in these formats: read just that corner.
        const rect = { x: frame.visibleRect.x, y: frame.visibleRect.y, width: columns, height: rows };
        const bytes = new Uint8Array(frame.allocationSize({ rect })), [plane] = await frame.copyTo(bytes, { rect });
        bright = (x, y) => bytes[plane.offset + y * plane.stride + x] > 128;
      } else {
        canvas ??= new OffscreenCanvas(columns, rows).getContext('2d', { willReadFrequently: true });
        canvas.drawImage(frame, 0, 0);
        const { data } = canvas.getImageData(0, 0, columns, rows);
        bright = (x, y) => data[(y * columns + x) * 4] > 128;
      }
      const word = row => { let value = 0; for (let bit = 0; bit < 32; bit++) if (bright(Math.floor((bit + 0.5) * cell), Math.floor((row + 0.5) * cell))) value = (value | (1 << bit)) >>> 0; return value; };
      const stamp = word(0), n = word(1);
      if (n !== last) {
        last = n;
        const age = ((at >>> 0) - stamp) | 0;
        if (age >= 0 && age < 5000) result.video.push([at, age]);
        if (compareEvery && ++count % compareEvery === 0) result.sharpness.push(compare(frame, n, stamp));
      }
      frame.close();
    }
  };
  /** Peak signal-to-noise ratio of the brightness, in dB, against the frame as it was drawn. */
  const compare = (frame, n, stamp) => {
    const pixels = draw => { const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true }); draw(context); return context.getImageData(0, 2 * BenchScene.CELL, width, height - 2 * BenchScene.CELL).data; };
    const original = pixels(context => BenchScene.draw(context, n, width, height, scene, stamp, fps)), received = pixels(context => context.drawImage(frame, 0, 0, width, height));
    let error = 0;
    for (let i = 0; i < original.length; i += 4) error += (0.299 * (original[i] - received[i]) + 0.587 * (original[i + 1] - received[i + 1]) + 0.114 * (original[i + 2] - received[i + 2])) ** 2;
    return 10 * Math.log10(65025 / Math.max(1e-6, error / (original.length / 4)));
  };
  const watchAudio = async track => {
    const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await context.resume();
    await context.audioWorklet.addModule(moduleUrl(`registerProcessor('pulse', class extends AudioWorkletProcessor {
      constructor() { super(); this.n = 0; this.last = -1e9; }
      process([input]) { const at = Date.now(); for (const sample of input?.[0] ?? []) { this.n++; if (Math.abs(sample) > 0.45 && this.n - this.last > 24000) { this.last = this.n; this.port.postMessage(at); } } return true; } });`));
    const node = new AudioWorkletNode(context, 'pulse'), silent = context.createGain();
    silent.gain.value = 0;
    context.createMediaStreamSource(new MediaStream([track])).connect(node).connect(silent).connect(context.destination);
    node.port.onmessage = event => result.audio.push(event.data);
  };
}
