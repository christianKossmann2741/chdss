/**
 * WebRTC settings that Chromium only exposes as start-up trials. They apply to what this computer
 * sends, so every viewer benefits without installing or configuring anything.
 *
 * - Playout delay: each video frame carries the wish to be shown as soon as it is decoded. A browser
 *   otherwise smooths and holds video back to match audio, which cost 30 to 100 ms on a local
 *   network. The Internet relay strips the wish and sets its own.
 * - Pacing: WebRTC spreads a frame over the time its average bitrate allows, times this factor. With
 *   the default of 2.5 a full-screen change (a slide, a new window) needed 100 to 200 ms just to
 *   leave the computer. On an uplink barely faster than the chosen bitrate it costs a few more lost
 *   packets; those viewers are better served by the Economy preset.
 */
export const WEBRTC_TRIALS = Object.freeze({
  'WebRTC-ForceSendPlayoutDelay': 'min_ms:0,max_ms:0',
  'WebRTC-Video-Pacing': 'factor:10.0'
});

export function fieldTrials(trials = WEBRTC_TRIALS) {
  return `${Object.entries(trials).map(([name, value]) => `${name}/${value}`).join('/')}/`;
}
