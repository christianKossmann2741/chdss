export function audioConstraints() {
  return {
    channelCount: { ideal: 2 },
    sampleRate: { ideal: 48000 },
    sampleSize: { ideal: 16 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false
  };
}

export function connectionPolicy() {
  return { iceServers: [], bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' };
}

/** Under pressure, text keeps its resolution and drops frames; motion keeps its frame rate. */
export function degradationFor(hint) {
  return hint === 'detail' || hint === 'text' ? 'maintain-resolution' : 'maintain-framerate';
}

export async function tuneSender(sender, options = {}) {
  if (!sender?.track) return;
  const parameters = sender.getParameters();
  parameters.encodings ??= [{}];
  parameters.encodings[0] ??= {};
  const encoding = parameters.encodings[0];
  encoding.priority = 'high';
  encoding.networkPriority = 'high';
  if (sender.track.kind === 'video') {
    // Keep the preset's hint: forcing 'motion' here used to silently undo the Detail preset.
    if (options.hint) sender.track.contentHint = options.hint;
    else if (!sender.track.contentHint) sender.track.contentHint = 'motion';
    parameters.degradationPreference = degradationFor(sender.track.contentHint);
    if (options.maxBitrate) encoding.maxBitrate = options.maxBitrate;
    if (options.maxFramerate) encoding.maxFramerate = options.maxFramerate;
    if (options.scale) encoding.scaleResolutionDownBy = options.scale;
  } else if (sender.track.kind === 'audio') {
    sender.track.contentHint = 'music';
    encoding.maxBitrate = 192_000;
  }
  await sender.setParameters(parameters);
}

/** Offers the codecs in this order. A browser that refuses the order still negotiates its own. */
export function preferCodecs(transceiver, codecs) {
  if (!codecs?.length || typeof transceiver?.setCodecPreferences !== 'function') return false;
  try { transceiver.setCodecPreferences(codecs); return true; } catch { return false; }
}

const AUDIO_HEADROOM_KBPS = 256;

/**
 * A new WebRTC sender starts its bandwidth estimate near 300 kbps and climbs for many seconds, so
 * every viewer used to open on a blurry, low-resolution picture. Chromium takes its starting
 * estimate from `x-google-start-bitrate` on the negotiated send codecs, which it reads from the
 * REMOTE description: apply this to the viewer's answer before `setRemoteDescription`.
 * Congestion control still backs off within about a second if the path cannot carry it.
 */
export function withStartBitrate(description, maxBitrate) {
  const kbps = Math.round(Number(maxBitrate) / 1000);
  if (!description?.sdp || !Number.isFinite(kbps) || kbps <= 0) return description;
  const start = kbps + AUDIO_HEADROOM_KBPS;
  const sections = description.sdp.split(/\r\n(?=m=)/);
  const boosted = sections.map(section => {
    if (!section.startsWith('m=video')) return section;
    const lines = section.split('\r\n');
    const payloads = lines
      .map(line => /^a=rtpmap:(\d+) (VP8|VP9|H264|AV1|H265)\//i.exec(line)?.[1])
      .filter(Boolean);
    for (const payload of payloads) {
      const prefix = `a=fmtp:${payload} `;
      const index = lines.findIndex(line => line.startsWith(prefix));
      if (index >= 0) {
        if (!lines[index].includes('x-google-start-bitrate')) lines[index] += `;x-google-start-bitrate=${start}`;
      } else {
        const rtpmap = lines.findIndex(line => line.startsWith(`a=rtpmap:${payload} `));
        lines.splice(rtpmap + 1, 0, `${prefix}x-google-start-bitrate=${start}`);
      }
    }
    return lines.join('\r\n');
  });
  return { type: description.type, sdp: boosted.join('\r\n') };
}

/**
 * Opus only sends stereo at a music bitrate when the RECEIVER's description asks for it. The viewer
 * therefore applies this to its own answer, and the host applies it again to the answer it receives.
 * Merges rather than appends, so applying it twice is harmless.
 */
export function preferOpusStereo(description) {
  if (!description?.sdp) return description;
  const lines = description.sdp.split('\r\n');
  const opus = lines.find(line => /^a=rtpmap:(\d+) opus\/48000\/2$/i.test(line));
  if (!opus) return description;
  const payload = opus.match(/^a=rtpmap:(\d+)/i)[1];
  const prefix = `a=fmtp:${payload} `;
  const wanted = { stereo: '1', 'sprop-stereo': '1', useinbandfec: '1', usedtx: '0', maxaveragebitrate: '192000' };
  const index = lines.findIndex(line => line.startsWith(prefix));
  const settings = new Map();
  if (index >= 0) {
    for (const part of lines[index].slice(prefix.length).split(';')) {
      const [key, ...value] = part.trim().split('=');
      if (key) settings.set(key, value.join('='));
    }
  }
  for (const [key, value] of Object.entries(wanted)) settings.set(key, value);
  const line = prefix + [...settings].map(([key, value]) => value === '' ? key : `${key}=${value}`).join(';');
  if (index >= 0) lines[index] = line;
  else lines.splice(lines.indexOf(opus) + 1, 0, line);
  return { type: description.type, sdp: lines.join('\r\n') };
}
