/**
 * Which video codec a local-network viewer gets, and what happens when that choice does not work out.
 *
 * Without a preference Chromium negotiates VP8, encoded on the processor once per viewer: at 1080p60
 * a laptop with anything else to do fell to 10 to 45 fps, and text looked softer. A graphics chip encodes
 * HEVC or H.264 for a fraction of the work and with a better picture, so hardware comes first.
 */

// Hardware first, in this order; then what a processor does best for the kind of picture.
const HARDWARE = ['h265', 'h264', 'av1', 'vp9', 'vp8'];
const SOFTWARE = { still: ['av1', 'vp9', 'vp8', 'h264'], moving: ['vp9', 'av1', 'vp8', 'h264'] };
// AV1 is the best software codec for screens, but at 60 fps it asks too much of an ordinary processor.
const softwareOrder = ({ hint, fps }) => hint === 'detail' || hint === 'text' || fps <= 30 ? SOFTWARE.still : SOFTWARE.moving;

export const codecFamily = codec => String(codec?.mimeType ?? codec ?? '').split('/').pop().toLowerCase();
/** Retransmission and error correction travel in the same list, but they are not a choice. */
const isMedia = codec => HARDWARE.includes(codecFamily(codec));
const contentType = codec => codec.sdpFmtpLine ? `${codec.mimeType};${codec.sdpFmtpLine}` : codec.mimeType;

/** H.264's High profile looks better than Main, and Main better than Baseline, at the same bitrate. */
const profile = codec => ({ 64: 0, '4d': 1 })[/profile-level-id=(..)/i.exec(codec.sdpFmtpLine ?? '')?.[1]?.toLowerCase()] ?? 2;

/**
 * Orders this computer's codecs for a broadcast. `encodingInfo` is MediaCapabilities.encodingInfo:
 * "powerEfficient" is the browser's name for a hardware encoder that handles this size and rate.
 * A codec that cannot be asked about is treated as software.
 */
export async function rankCodecs(codecs, { width = 1920, height = 1080, fps = 30, bitrate = 5_000_000, hint = 'motion' } = {}, encodingInfo = configuration => globalThis.navigator.mediaCapabilities.encodingInfo(configuration)) {
  const probed = await Promise.all(codecs.map(async (codec, index) => {
    if (!isMedia(codec)) return { codec, index, media: false };
    let hardware = false, supported = true;
    try {
      const info = await encodingInfo({ type: 'webrtc', video: { contentType: contentType(codec), width, height, framerate: fps, bitrate } });
      supported = info.supported !== false;
      hardware = supported && info.smooth !== false && info.powerEfficient === true;
    } catch { /* Not every codec string is understood; negotiation still decides. */ }
    return { codec, index, media: true, hardware, supported };
  }));
  const software = softwareOrder({ hint, fps });
  const place = (order, codec) => { const index = order.indexOf(codecFamily(codec)); return index < 0 ? order.length : index; };
  // HEVC has no software encoder at all: without hardware it can only come last.
  const rank = entry => entry.hardware ? place(HARDWARE, entry.codec) : 100 + place(software, entry.codec) + (entry.supported ? 0 : 100);
  const media = probed.filter(entry => entry.media).sort((a, b) => rank(a) - rank(b) || profile(a.codec) - profile(b.codec) || a.index - b.index);
  return { codecs: [...media, ...probed.filter(entry => !entry.media)].map(entry => entry.codec), hardware: media.filter(entry => entry.hardware).map(entry => codecFamily(entry.codec)) };
}

/** The ranking without the families in `avoid`, unless nothing would be left to send. */
export function withoutFamilies(codecs, avoid) {
  const kept = codecs.filter(codec => !avoid.has(codecFamily(codec)));
  return kept.some(isMedia) ? kept : codecs;
}

const PATIENCE = 4; // Consecutive seconds of the same symptom before anything is changed.

/**
 * Watches one viewer's sender, once a second. Hardware encoders are drivers, and drivers fail in
 * their own ways: some accept a configuration and then produce nothing, some produce a stream that a
 * viewer's decoder rejects. Both look like a frozen picture and never recover by themselves.
 */
export class SenderHealth {
  #before = null;
  #stalled = 0;
  #refused = 0;

  /** Returns 'stalled' (nothing is encoded), 'refused' (the viewer keeps asking to start over) or null. */
  observe(reports) {
    let video, source, remote;
    const codecs = new Map();
    reports?.forEach?.(report => {
      const kind = report.kind ?? report.mediaType;
      if (report.type === 'codec') codecs.set(report.id, report.mimeType);
      if (kind !== 'video') return;
      if (report.type === 'outbound-rtp') video = report;
      if (report.type === 'media-source') source = report;
      if (report.type === 'remote-inbound-rtp') remote = report;
    });
    if (!video) return null;
    this.codec = codecFamily(codecs.get(video.codecId));
    this.hardware = video.powerEfficientEncoder;
    const now = { encoded: video.framesEncoded ?? 0, captured: source?.frames ?? 0, asked: video.pliCount ?? 0, time: video.totalEncodeTime ?? 0 };
    const before = this.#before;
    this.#before = now;
    this.encodeMs = 0;
    if (!before || now.encoded < before.encoded) return null;
    // How long a frame spent in the encoder during this second, waiting included.
    if (now.encoded > before.encoded) this.encodeMs = (now.time - before.time) / (now.encoded - before.encoded) * 1000;
    // A still screen may deliver few frames; an encoder is only at fault while frames go in.
    const fed = now.captured - before.captured;
    // Without bandwidth WebRTC itself pauses the encoder; another codec would not help.
    const paused = video.active === false || video.qualityLimitationReason === 'bandwidth';
    this.#stalled = fed >= 5 && now.encoded === before.encoded && !paused ? this.#stalled + 1 : 0;
    const lossy = (remote?.fractionLost ?? 0) > 0.02;
    this.#refused = now.asked > before.asked && !lossy ? this.#refused + 1 : 0;
    if (this.#stalled >= PATIENCE) return 'stalled';
    if (this.#refused >= PATIENCE) return 'refused';
    return null;
  }
}

/** What to give up, one step after the other. Motion keeps moving; text keeps its sharpness longest. */
export function reliefSteps({ fps, hint }) {
  if (hint === 'detail' || hint === 'text') return [{ fps, scale: 1 }, { fps: Math.min(fps, fps > 30 ? 30 : 20), scale: 1 }, { fps: 15, scale: 1 }, { fps: 15, scale: 1.5 }];
  if (fps > 30) return [{ fps, scale: 1 }, { fps: 30, scale: 1 }, { fps: 30, scale: 1.5 }, { fps: 30, scale: 2 }];
  return [{ fps, scale: 1 }, { fps, scale: 1.5 }, { fps, scale: 2 }, { fps: Math.min(fps, 20), scale: 2 }];
}

const PATIENT_FOR = 20; // Seconds at ease before more is asked of the encoder again.

/**
 * Keeps the encoder from falling behind. A hardware encoder that is too slow for a moment (a game
 * occupies the graphics chip) does not drop frames: the browser queues up to fifteen in front of it,
 * WebRTC sees nothing wrong, and viewers watch the past, half a second old, for as long as it lasts.
 * Fed once a second with the longest time a frame spent in an encoder, this gives up frame rate or
 * size within two seconds, and takes it back when the encoder has been at ease for a while. A step
 * back up that fails again is retried after twice the time.
 */
export class EncoderGovernor {
  #slow = 0;
  #calm = 0;
  #patience = PATIENT_FOR;
  #sinceLift = Infinity;
  level = 0;

  constructor(settings) { this.steps = reliefSteps(settings); }
  get step() { return this.steps[this.level]; }

  /** Returns true when `step` changed. */
  observe(encodeMs) {
    if (!(encodeMs > 0)) return false; // Nothing was encoded: a still screen, or no viewer.
    const limit = Math.max(45, 1800 / this.step.fps);
    this.#sinceLift++;
    if (this.#sinceLift === 120) this.#patience = PATIENT_FOR; // The last step up has held.
    this.#slow = encodeMs > limit ? this.#slow + 1 : 0;
    this.#calm = encodeMs < limit * 0.7 ? this.#calm + 1 : 0;
    if (this.#slow >= 2 && this.level < this.steps.length - 1) {
      if (this.#sinceLift < 30) this.#patience = Math.min(this.#patience * 2, PATIENT_FOR * 16);
      this.level++; this.#slow = 0; this.#calm = 0;
      return true;
    }
    if (this.level && this.#calm >= this.#patience) {
      this.level--; this.#slow = 0; this.#calm = 0; this.#sinceLift = 0;
      return true;
    }
    return false;
  }
}
