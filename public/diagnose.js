/** Diagnostics build only: turns WebRTC statistics and viewer reports into readable log lines. */

const megabits = bits => `${(bits / 1_000_000).toFixed(2)} Mbps`;
const percent = fraction => `${(fraction * 100).toFixed(1)}%`;
const milliseconds = seconds => `${Math.round(seconds * 1000)} ms`;
export const decibels = peak => peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dB` : '-inf dB';
/** A short, non-secret label for a viewer in the log. */
export const shortId = id => String(id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'unknown';

/**
 * One line about what this computer is sending to one viewer (or to the relay).
 *
 * `reports` is an RTCStatsReport, or a list of them. `previous` is the `state` this function returned
 * last time for the same connection: counters are reported as the change since then, over `seconds`.
 */
export function summarizeSender(reports, previous = new Map(), seconds = 5) {
  const all = new Map();
  for (const set of [].concat(reports ?? [])) set?.forEach?.(report => { if (report?.id) all.set(report.id, report); });
  const state = new Map();
  const change = (report, key) => {
    const value = Number(report[key] ?? 0);
    state.set(`${report.id}:${key}`, value);
    const before = previous.get(`${report.id}:${key}`);
    return before === undefined ? 0 : Math.max(0, value - before);
  };
  const span = Math.max(0.001, seconds);
  const kind = report => report.kind ?? report.mediaType;
  const video = [], audio = [], source = [], received = [], path = [];
  for (const report of all.values()) {
    if (report.type === 'outbound-rtp' && kind(report) === 'video') {
      const codec = all.get(report.codecId)?.mimeType?.split('/')[1] ?? 'unknown codec';
      video.push(`video ${report.frameWidth ?? '?'}x${report.frameHeight ?? '?'} at ${Math.round(report.framesPerSecond ?? 0)} fps, ${megabits(change(report, 'bytesSent') * 8 / span)}${report.targetBitrate ? ` (target ${megabits(report.targetBitrate)})` : ''}, ${codec}${report.encoderImplementation ? ` by ${report.encoderImplementation}` : ''}, quality limited by ${report.qualityLimitationReason ?? 'unknown'}, ${change(report, 'framesEncoded')} frames encoded, ${change(report, 'nackCount')} resend requests, ${change(report, 'pliCount')} keyframe requests`);
    } else if (report.type === 'outbound-rtp' && kind(report) === 'audio') {
      audio.push(`audio ${Math.round(change(report, 'bytesSent') * 8 / span / 1000)} kbps in ${change(report, 'packetsSent')} packets`);
    } else if (report.type === 'media-source' && kind(report) === 'audio') {
      const energy = change(report, 'totalAudioEnergy'), duration = change(report, 'totalSamplesDuration');
      // No new samples means the track itself has stalled; samples without energy are silence.
      source.push(previous.has(`${report.id}:totalSamplesDuration`) && !duration ? 'audio source DELIVERED NO SAMPLES' : `audio source level ${decibels(duration ? Math.sqrt(energy / duration) : 0)}`);
    } else if (report.type === 'remote-inbound-rtp') {
      received.push(`viewer received ${kind(report) ?? 'media'} with ${percent(report.fractionLost ?? 0)} loss${report.roundTripTime === undefined ? '' : `, round trip ${milliseconds(report.roundTripTime)}`}`);
    }
  }
  // The pair in use: the one the transport names, otherwise the first that was nominated.
  const pairs = [...all.values()].filter(report => report.type === 'candidate-pair');
  const selected = [...all.values()].find(report => report.type === 'transport' && report.selectedCandidatePairId)?.selectedCandidatePairId;
  const pair = pairs.find(report => report.id === selected) ?? pairs.find(report => report.state === 'succeeded' && (report.nominated || report.selected));
  if (pair) {
    const local = all.get(pair.localCandidateId), far = all.get(pair.remoteCandidateId);
    path.push(`path ${local?.candidateType ?? '?'} to ${far?.candidateType ?? '?'} over ${local?.protocol ?? '?'}${pair.availableOutgoingBitrate ? `, ${megabits(pair.availableOutgoingBitrate)} available` : ''}`);
  }
  const text = [...video, ...audio, ...source, ...received, ...path].join('; ');
  // Without an earlier reading there is nothing to measure a rate against.
  return { text: text && !previous.size ? `${text} [first reading: rates and counts start with the next one]` : text, state };
}

/** A viewer's own report: only short, plain values are written to the log. */
export function describeReport(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'nothing readable';
  const parts = [];
  for (const [key, value] of Object.entries(payload).slice(0, 24)) {
    if (!/^[a-zA-Z]{1,20}$/.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) parts.push(`${key} ${value}`);
    else if (typeof value === 'boolean') parts.push(`${key} ${value ? 'yes' : 'no'}`);
    else if (typeof value === 'string') parts.push(`${key} ${value.replace(/[^\x20-\x7e]/g, '?').slice(0, 160)}`);
  }
  return parts.join(', ') || 'nothing readable';
}
