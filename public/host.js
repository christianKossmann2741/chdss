import { connectionPolicy, preferCodecs, preferOpusStereo, tuneSender, withStartBitrate } from './webrtc.js';
import { EncoderGovernor, SenderHealth, codecFamily, rankCodecs, withoutFamilies } from './codecs.js';
import { captureOptions, presets, relayOrigin, validateCapture } from './broadcast.js';
import { RelayPublisher } from './remote.js';
import { FilteredAudio } from './filtered-audio.js';
import { FlapBoard, Sparkline, Ticker, Waveform, barcode, boot, clock, formatBitrate, groupDigits, scramble, screenFilter, timecode, typewriter } from './hud.js';
import { decibels, describeReport, shortId, summarizeSender } from './diagnose.js';

let token;
let details;
const peers = new Map();
const waitingViewers = new Set();
let socket;
let stream;
let filteredAudio;
let shareGeneration = 0;
let audioLabel = 'Filtered audio';
// The codecs this computer sends, best first, and what went wrong with some of them in this session.
let videoCodecs = [];
const failedCodecs = new Set();
const refusedCodecs = new Map();
let activeCodec = '';
let governor;
const $ = id => document.getElementById(id);
let starting = false;
let stopping = false;
let startedAt = 0;
let remoteBusy = false;
let closing = false;
let relaySessionOpen = false;
let relayHost = '';
let uplinkRate = 0;
let previousBytes = new Map();
let previousSample = 0;
// Diagnostics build only (see `diag`): what is remembered between two entries in the session log.
let diagnosing = false;
let beats = 0;
let reportedAt = 0;
let meterPeak = 0;
let heard = { reports: 0, frames: 0, peak: 0, last: null };
let previousUnderruns = 0;
let previousClock = null;
const senderHistory = new Map();
const viewerFlaps = new FlapBoard($('viewerFlaps'), { length: 2 });
const meter = new Waveform($('audioMeter'), { bars: 56 });
const miniMeter = new Waveform($('miniWave'), { bars: 40 });
const uplinkChart = new Sparkline($('uplinkChart'), { capacity: 60 });
const ticker = new Ticker($('ticker'));
const remote = new RelayPublisher((state, count) => {
  diag(`relay: ${state}, ${count} remote viewer${count === 1 ? '' : 's'}`);
  $('remoteStatus').textContent = state === 'connected' ? `Server connected · ${count} remote viewer${count === 1 ? '' : 's'}` : state === 'reconnecting' ? 'Reconnecting to server…' : 'Server disconnected';
  updateViewerCount();
});
const settings = () => ({ height: Number($('quality').value), fps: Number($('frameRate').value), bitrate: Number($('bitrate').value), hint: presets[$('preset').value]?.hint ?? 'motion' });

function lockCapture(locked) {
  for (const id of ['source', 'refreshSources', 'preset', 'quality', 'frameRate', 'bitrate', 'includeAudio']) $(id).disabled = locked;
  $('shareButton').disabled = locked || !$('source').value;
  if (!locked && !stream) setRoute();
}

/** Status line + route rail. Each step is '', 'active', 'done' or 'skipped'. */
function setRoute(steps = {}, message) {
  const hasSource = Boolean($('source').value);
  const state = { source: hasSource ? 'done' : 'active', capture: '', audio: '', air: '', ...steps };
  for (const item of $('route').children) item.className = state[item.dataset.step] ?? '';
  if (message === undefined) message = hasSource ? `Ready · ${$('source').selectedOptions[0]?.textContent ?? 'source'} · press start` : 'Select a source';
  typewriter($('typeline'), message);
}

function setTitle(text) {
  if ($('stateTitle').textContent !== text) scramble($('stateTitle'), text, { duration: 380 });
}

async function refreshSources() {
  if (stream || starting) return;
  $('refreshSources').disabled = true;
  try {
    const selected = $('source').value;
    const sources = await window.chdss.sources();
    $('source').replaceChildren(...sources.map(source => new Option(source.name, source.id)));
    if (sources.some(source => source.id === selected)) $('source').value = selected;
    $('sourceSummary').textContent = sources.length ? $('source').selectedOptions[0].textContent : 'No screens available';
    if (!sources.length) setError('No screens or windows are available. Check recording permissions, then refresh sources.');
    else setError();
  } catch (error) { setError(`Could not list screens or windows: ${error.message}. Grant screen-recording access, then fully quit and reopen CHDSS.`); }
  finally { lockCapture(false); }
}

function setError(message = '') {
  if (message) diag(`notice shown: ${message}`);
  $('errorNotice').textContent = message;
  $('errorNotice').classList.toggle('hidden', !message);
}

function socketUrl() {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal`;
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function viewerTotal() { return peers.size + waitingViewers.size + remote.viewers; }

function updateViewerCount() {
  const total = viewerTotal();
  $('viewerCount').textContent = String(total);
  viewerFlaps.set(total);
  $('uplinkN').textContent = `N = ${peers.size + remote.viewers}`;
}

/** The chosen quality, less what this computer cannot keep up with at the moment. */
function videoTuning() {
  const { fps, scale } = governor?.step ?? { fps: settings().fps, scale: 1 };
  return { maxBitrate: settings().bitrate, maxFramerate: fps, ...(governor ? { scale } : {}) };
}

async function createPeer(viewerId) {
  if (!stream || peers.has(viewerId)) return;
  waitingViewers.delete(viewerId);
  const peer = new RTCPeerConnection(connectionPolicy());
  peer.pendingCandidates = [];
  peer.health = new SenderHealth();
  peers.set(viewerId, peer);
  updateViewerCount();
  diag(`viewer ${shortId(viewerId)}: connecting`);
  peer.onicecandidate = event => event.candidate && send({ type: 'signal', viewerId, payload: { candidate: event.candidate } });
  peer.oniceconnectionstatechange = () => diag(`viewer ${shortId(viewerId)}: network path ${peer.iceConnectionState}`);
  peer.onconnectionstatechange = () => {
    diag(`viewer ${shortId(viewerId)}: connection ${peer.connectionState}`);
    if (peer.connectionState === 'failed') note('a LAN viewer connection failed');
    if (['failed', 'closed'].includes(peer.connectionState)) removePeer(viewerId);
  };
  for (const track of stream.getTracks()) {
    const transceiver = peer.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    if (track.kind === 'video') preferCodecs(transceiver, withoutFamilies(videoCodecs, new Set([...failedCodecs, ...refusedCodecs.get(viewerId) ?? []])));
    await tuneSender(transceiver.sender, track.kind === 'video' ? videoTuning() : {});
  }
  const offer = preferOpusStereo(await peer.createOffer());
  // The viewer may have left, or sharing may have stopped, while the offer was prepared.
  if (peers.get(viewerId) !== peer) return;
  await peer.setLocalDescription(offer);
  send({ type: 'signal', viewerId, payload: { description: peer.localDescription } });
}

function removePeer(viewerId) {
  peers.get(viewerId)?.close();
  peers.delete(viewerId);
  senderHistory.delete(viewerId);
  refusedCodecs.delete(viewerId);
  waitingViewers.delete(viewerId);
  updateViewerCount();
}

/** Orders the codecs for the chosen quality. Asking takes a moment, so it happens once per broadcast. */
async function chooseCodecs() {
  failedCodecs.clear();
  refusedCodecs.clear();
  governor = new EncoderGovernor(settings());
  const { height, fps, bitrate, hint } = settings();
  const lines = Number.isFinite(height) ? height : Math.round(screen.height * devicePixelRatio);
  try {
    const ranked = await rankCodecs(RTCRtpSender.getCapabilities('video')?.codecs ?? [], { width: Math.round(lines * 16 / 9), height: lines, fps, bitrate, hint });
    videoCodecs = ranked.codecs;
    note(`video codecs in order: ${[...new Set(ranked.codecs.map(codecFamily))].filter(name => ['h265', 'h264', 'av1', 'vp9', 'vp8'].includes(name)).join(', ')}; hardware: ${[...new Set(ranked.hardware)].join(', ') || 'none'}`);
  } catch (error) { videoCodecs = []; note(`video codecs keep the browser's order: ${error.message}`); }
}

/**
 * A codec that produces nothing, or that a viewer cannot decode, is replaced while on air. Uses the
 * statistics `sampleUplink` has just collected.
 */
async function checkViewers() {
  let slowest = 0;
  for (const [viewerId, peer] of [...peers]) {
    if (peer.connectionState !== 'connected') continue;
    const symptom = peer.health.observe(peer.reports);
    slowest = Math.max(slowest, peer.health.encodeMs ?? 0);
    activeCodec = peer.health.codec ? `${peer.health.codec.toUpperCase()}${peer.health.hardware ? ' · hardware' : ''}` : activeCodec;
    if (!symptom || !peer.health.codec || peers.get(viewerId) !== peer) continue;
    note(`viewer ${shortId(viewerId)}: ${peer.health.codec} ${symptom === 'stalled' ? 'produced no pictures on this computer' : 'was not decoded by the viewer'}; trying the next codec`);
    if (symptom === 'stalled') failedCodecs.add(peer.health.codec);
    else refusedCodecs.set(viewerId, new Set([...refusedCodecs.get(viewerId) ?? [], peer.health.codec]));
    const refused = refusedCodecs.get(viewerId);
    removePeer(viewerId);
    if (refused) refusedCodecs.set(viewerId, refused);
    try { await createPeer(viewerId); } catch (error) { removePeer(viewerId); diag(`viewer ${shortId(viewerId)}: could not restart (${error.message})`); }
  }
  const before = governor?.level;
  if (!governor?.observe(slowest)) return;
  const { fps, scale } = governor.step;
  note(governor.level > before ? `the video encoder fell behind (${Math.round(slowest)} ms per frame): now sending ${fps} fps${scale > 1 ? ` at 1/${scale} size` : ''}` : `the video encoder keeps up again: now sending ${fps} fps${scale > 1 ? ` at 1/${scale} size` : ''}`);
  await Promise.all([...peers.values()].map(async peer => {
    for (const sender of peer.getSenders()) if (sender.track?.kind === 'video') await tuneSender(sender, videoTuning()).catch(() => {});
  }));
}

async function handleSignal(message) {
  const peer = peers.get(message.viewerId);
  if (!peer) return;
  if (message.payload.description) {
    // Start at the chosen bitrate instead of a ~300 kbps ramp, and make Opus really send stereo.
    await peer.setRemoteDescription(withStartBitrate(preferOpusStereo(message.payload.description), Number($('bitrate').value)));
    for (const candidate of peer.pendingCandidates) await peer.addIceCandidate(candidate);
    peer.pendingCandidates = [];
  }
  if (message.payload.candidate) {
    if (peer.remoteDescription) await peer.addIceCandidate(message.payload.candidate);
    else peer.pendingCandidates.push(message.payload.candidate);
  }
}

function connect() {
  socket = new WebSocket(socketUrl());
  socket.onopen = () => { diag('signalling connected'); send({ type: 'hello', role: 'host', token }); };
  socket.onmessage = async event => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'viewer-joined') {
        diag(`viewer ${shortId(message.viewerId)}: joined${stream ? '' : ', waiting for a broadcast'}`);
        if (stream) await createPeer(message.viewerId);
        else { waitingViewers.add(message.viewerId); updateViewerCount(); }
      }
      if (message.type === 'viewer-left') { diag(`viewer ${shortId(message.viewerId)}: left`); removePeer(message.viewerId); }
      if (message.type === 'signal') await handleSignal(message);
      // Diagnostics build: what the viewer's own browser measures (see server.js).
      if (message.type === 'viewer-report') diag(`viewer ${shortId(message.viewerId)} reports: ${describeReport(message.payload)}`);
    } catch (error) { setError(`Connection error: ${error.message}`); }
  };
  socket.onclose = event => {
    diag(`signalling closed (${event.code})`);
    for (const id of [...peers.keys()]) removePeer(id);
    waitingViewers.clear();
    updateViewerCount();
    if (!closing && event.code !== 1008) setTimeout(connect, 1000);
    else if (!closing) setError('Local broadcaster authentication failed. Quit and reopen CHDSS.');
  };
}

/** The loudest sample of the last twentieth of a second, measured by the audio thread itself. */
function showLevel(peak) {
  meterPeak = Math.max(meterPeak, peak);
  if (asleep || !stream) return;
  // Perceptual curve so quiet program audio is still visibly alive.
  const level = stream.getAudioTracks()[0]?.enabled ? Math.min(1, Math.sqrt(peak) * 1.15) : 0;
  meter.push(level);
  miniMeter.push(level);
}

/**
 * The studio's own screen costs graphics time that a game or a video call on this computer needs more.
 * In the background its decorations stand still; minimised or hidden it draws nothing at all. What
 * viewers receive does not pass through here.
 */
let asleep = false;
function setWindowState(state) {
  document.body.classList.toggle('resting', state !== 'active');
  if (asleep === (state === 'hidden')) return;
  asleep = state === 'hidden';
  diag(`studio window ${asleep ? 'is out of sight: its preview and meters are paused' : 'is back: preview and meters resume'}`);
  $('preview').srcObject = asleep ? null : stream ?? null;
  filteredAudio?.setLevels(!asleep || diagnosing);
  if (!asleep) void heartbeat();
}

/** Measures actual bytes leaving this machine across LAN peers and the relay upload. */
async function sampleUplink() {
  const counters = new Map();
  await Promise.all([...peers].map(async ([viewerId, peer]) => {
    try { peer.reports = await peer.getStats(); peer.reports.forEach(report => { if (report.type === 'outbound-rtp') counters.set(`${viewerId}:${report.id}`, report.bytesSent ?? 0); }); } catch { /* Stats are optional. */ }
  }));
  try { for (const [id, bytes] of await remote.bytesSent()) counters.set(`relay:${id}`, bytes); } catch { /* Stats are optional. */ }
  const now = performance.now();
  let delta = 0;
  for (const [id, bytes] of counters) { const before = previousBytes.get(id); if (before !== undefined && bytes >= before) delta += bytes - before; }
  uplinkRate = previousSample ? delta * 8 / ((now - previousSample) / 1000) : 0;
  previousBytes = counters;
  previousSample = now;
}

/**
 * Diagnostics build: every five seconds on air, where the picture and the sound are along their way
 * from capture to each viewer. A stage that reports nothing, or only silence, is where it stopped.
 */
async function reportProgress() {
  const now = performance.now();
  const seconds = reportedAt ? (now - reportedAt) / 1000 : 5;
  reportedAt = now;
  const video = stream?.getVideoTracks()[0];
  const audio = stream?.getAudioTracks()[0];
  const actual = video?.getSettings() ?? {};
  diag(`capture: video ${actual.width ?? '?'}x${actual.height ?? '?'} at ${Math.round(actual.frameRate ?? 0)} fps (${video?.readyState ?? 'missing'}${video?.muted ? ', paused by the system' : ''}), ${audio ? `audio track ${audio.readyState}${audio.enabled ? '' : ', muted by the host'}${audio.muted ? ', paused by the system' : ''}` : 'no audio track'}, ${viewerTotal()} viewer${viewerTotal() === 1 ? '' : 's'}, sending ${formatBitrate(uplinkRate)}`);
  if (filteredAudio) {
    const reading = { ...filteredAudio.clock, at: now };
    const rendered = previousClock ? `${(reading.time - previousClock.time).toFixed(2)} s rendered in ${((now - previousClock.at) / 1000).toFixed(2)} s` : 'first reading';
    previousClock = reading;
    const worklet = heard.last
      ? `received ${(heard.frames / 48000).toFixed(2)} s of audio, ${heard.last.ms} ms queued (cushion ${heard.last.targetMs} ms), ${Math.max(0, heard.last.underruns - previousUnderruns)} dropouts, ${heard.last.trimmedMs} ms trimmed so far, loudest ${decibels(heard.peak)}`
      : 'NO REPORT (waiting for audio, or not running)';
    if (heard.last) previousUnderruns = heard.last.underruns;
    heard = { reports: 0, frames: 0, peak: 0, last: null };
    diag(`audio path: clock ${reading.state}, ${rendered}; playback queue ${worklet}; level meter ${decibels(meterPeak)}`);
    meterPeak = 0;
  }
  for (const [viewerId, peer] of peers) {
    try {
      const summary = summarizeSender(await peer.getStats(), senderHistory.get(viewerId), seconds);
      senderHistory.set(viewerId, summary.state);
      diag(`viewer ${shortId(viewerId)} (${peer.connectionState}): ${summary.text || 'no statistics yet'}`);
    } catch (error) { diag(`viewer ${shortId(viewerId)}: statistics unavailable (${error.message})`); }
  }
  if (remote.connected) {
    try {
      const summary = summarizeSender(await remote.reports(), senderHistory.get('relay'), seconds);
      senderHistory.set('relay', summary.state);
      diag(`relay (${remote.viewers} viewer${remote.viewers === 1 ? '' : 's'}): ${summary.text || 'nothing published'}`);
    } catch (error) { diag(`relay: statistics unavailable (${error.message})`); }
  }
}

let beating = false;
async function heartbeat() {
  if (beating) return;
  beating = true;
  try { await pulse(); } finally { beating = false; }
}

async function pulse() {
  const live = Boolean(stream);
  if (live) {
    const videoTrack = stream.getVideoTracks()[0];
    const actual = videoTrack?.getSettings() ?? {};
    const seconds = (performance.now() - startedAt) / 1000;
    $('elapsed').textContent = timecode(seconds);
    $('timecodeLabel').textContent = 'On air';
    $('streamStats').textContent = `${actual.width ?? '—'} × ${actual.height ?? '—'} · ${Math.round(actual.frameRate ?? 0)} fps`;
    const fidelity = actual.frameRate ? Math.min(0.99, actual.frameRate / Number($('frameRate').value)) : 0;
    $('lockTag').textContent = `Lock ${fidelity.toFixed(2)}`;
    await sampleUplink();
    await checkViewers();
    if (!asleep) uplinkChart.push(uplinkRate);
    if (diagnosing && ++beats % 5 === 0) await reportProgress();
  } else {
    $('elapsed').textContent = clock();
    $('timecodeLabel').textContent = 'Local';
    uplinkRate = 0;
  }
  if (asleep) return;
  $('uplinkValue').textContent = groupDigits(uplinkRate / 1000);
  const lan = $('networkAdapter').selectedOptions[0]?.textContent?.split(' · ')[0] ?? '—';
  const actual = live ? stream.getVideoTracks()[0]?.getSettings() ?? {} : {};
  const { height, fps } = settings();
  ticker.set([
    ['Status', live ? 'On air' : starting ? 'Arming' : 'Standby', live ? 'hot' : ''],
    ['Viewers', `${viewerTotal()} · LAN ${peers.size + waitingViewers.size} · NET ${remote.viewers}`],
    ['Source', $('source').selectedOptions[0]?.textContent ?? '—'],
    ['Capture', live ? `${actual.width ?? '—'}×${actual.height ?? '—'} @ ${Math.round(actual.frameRate ?? 0)} fps` : `${Number.isFinite(height) ? `${height}p` : 'native'} @ ${fps} fps`],
    ...(live && governor?.level ? [['Encoder', `Busy · eased to ${governor.step.fps} fps${governor.step.scale > 1 ? ` · 1/${governor.step.scale} size` : ''}`, 'hot']] : []),
    ['Uplink', live ? formatBitrate(uplinkRate) : 'idle', live && uplinkRate ? 'hot' : ''],
    ['Cap', formatBitrate(Number($('bitrate').value))],
    ['Audio', live ? $('audioStatus').textContent : $('includeAudio').checked ? 'Filtered · armed' : 'Video only'],
    ['Codec', `${live && activeCodec ? `${activeCodec} + ` : ''}Opus 48k stereo`],
    ['LAN', lan],
    ['Relay', relaySessionOpen ? relayHost : 'Offline', relaySessionOpen ? 'hot' : ''],
    ['Pairing', '192-bit · rotates each launch'],
    ['Trackers', '0'],
    ['Build', `CHDSS ${details?.version ?? ''}`]
  ]);
}

const note = message => { try { void window.chdss.log?.(message); } catch { /* Diagnostics are optional. */ } };
/** Detail that only the diagnostics build writes to its session log. */
function diag(message) { if (diagnosing) note(message); }

/** `reason` is recorded in the diagnostics log; event objects from DOM handlers count as a manual stop. */
async function stopShare(reason) {
  if (stopping) return;
  stopping = true;
  try {
  if (stream) note(`share stopped: ${typeof reason === 'string' ? reason : 'by the host'}`);
  shareGeneration++;
  const audio = filteredAudio;
  filteredAudio = null;
  send({ type: 'stream-stopped' });
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  for (const id of [...peers.keys()]) { removePeer(id); waitingViewers.add(id); }
  updateViewerCount();
  activeCodec = '';
  meter.clear();
  miniMeter.clear();
  uplinkChart.clear();
  previousBytes = new Map();
  previousSample = 0;
  beats = 0; reportedAt = 0; meterPeak = 0; previousUnderruns = 0; previousClock = null;
  heard = { reports: 0, frames: 0, peak: 0, last: null };
  senderHistory.clear();
  document.body.classList.remove('on-air');
  $('preview').srcObject = null;
  $('previewFrame').classList.remove('has-video');
  $('previewEmpty').classList.remove('hidden');
  $('shareButton').classList.remove('hidden');
  $('stopButton').classList.add('hidden');
  $('liveBadge').textContent = 'Offline';
  $('liveBadge').className = 'badge waiting';
  $('audioStatus').textContent = 'Not captured';
  $('lockTag').textContent = 'Lock 0.00';
  $('streamStats').textContent = 'Ready to broadcast';
  $('muteAudio').disabled = true;
  $('audioPanel').classList.remove('muted', 'recovering');
  $('audioBuffer').textContent = '48k · stereo';
  setTitle('Standby');
  lockCapture(true);
  await audio?.stop();
  if (!audio) await window.chdss.stopAudio();
  await window.chdss.setSharing(false);
  try { await remote.unpublish(); } catch { setError('The Internet upload stopped unexpectedly. End the Internet session before reconnecting.'); }
  } finally { stopping = false; lockCapture(starting); void heartbeat(); }
}

async function startShare() {
  if (starting || stopping || stream || !$('source').value) return;
  starting = true;
  const generation = ++shareGeneration;
  lockCapture(true);
  setError();
  setTitle('Arming');
  setRoute({ source: 'done', capture: 'active' }, 'Acquiring capture…');
  let captured;
  try {
    diag(`starting: ${$('source').value.split(':')[0]} source, preset ${$('preset').value}, ${$('quality').value === 'native' ? 'native resolution' : `${$('quality').value}p`} at ${$('frameRate').value} fps, cap ${$('bitrate').value} bps, audio ${$('includeAudio').checked ? 'on' : 'off'}`);
    const choosing = chooseCodecs();
    await window.chdss.selectSource($('source').value);
    captured = await navigator.mediaDevices.getDisplayMedia(captureOptions(settings(), false));
    diag('screen capture granted');
    captured.getVideoTracks()[0].onended = () => stopShare('capture ended during start');
    if ($('includeAudio').checked) {
      setRoute({ source: 'done', capture: 'done', audio: 'active' }, 'Opening filtered audio…');
      const audio = new FilteredAudio(window.chdss, {
        onFailure: message => { void stopShare(`audio failed: ${message}`); setError(`Sharing stopped: ${message}`); },
        onLevel: showLevel,
        onBuffer: report => {
          $('audioBuffer').textContent = `Buffer ≈ ${report.ms} ms`;
          heard = { reports: heard.reports + 1, frames: heard.frames + (report.receivedFrames ?? 0), peak: Math.max(heard.peak, report.peak ?? 0), last: report };
        },
        onTrace: diag,
        // The helper heals capture hiccups by itself: say so instead of ending the broadcast.
        onStatus: ({ state }) => {
          if (!stream || state === 'admitted') return;
          const muted = stream.getAudioTracks()[0]?.enabled === false;
          $('audioStatus').textContent = state === 'recovering' ? `${audioLabel} · reconnecting…` : `${audioLabel} · ${muted ? 'muted' : 'live'}`;
          $('audioPanel').classList.toggle('recovering', state === 'recovering');
        }
      });
      filteredAudio = audio;
      const result = await audio.start($('source').value);
      captured.addTrack(result.track);
      audioLabel = result.scope === 'application' ? 'Selected application' : 'Screen · Discord excluded';
    }
    await choosing;
    if (generation !== shareGeneration || captured.getVideoTracks()[0].readyState === 'ended') { captured.getTracks().forEach(track => track.stop()); return; }
    const { audioTrack, videoTrack } = validateCapture(captured, $('includeAudio').checked);
    stream = captured;
    if (audioTrack) audioTrack.contentHint = 'music';
    videoTrack.contentHint = presets[$('preset').value]?.hint ?? 'motion';
    // Without this notice an ended capture looked like the app had simply stopped on its own.
    videoTrack.onended = () => { void stopShare('the screen or window capture ended'); setError('Sharing stopped: the screen or window capture ended. The window was closed, or the system stopped the capture. Start the broadcast again.'); };
    if (audioTrack) audioTrack.onended = () => { void stopShare('the filtered audio track ended'); setError('Sharing stopped because filtered audio ended. Restart sharing.'); };
    $('preview').srcObject = asleep ? null : stream;
    filteredAudio?.setLevels(!asleep || diagnosing);
    $('previewFrame').classList.add('has-video');
    $('previewEmpty').classList.add('hidden');
    $('shareButton').classList.add('hidden');
    $('stopButton').classList.remove('hidden');
    $('liveBadge').textContent = 'Live';
    $('liveBadge').className = 'badge live';
    document.body.classList.add('on-air');
    setTitle('On air');
    setRoute({ source: 'done', capture: 'done', audio: audioTrack ? 'done' : 'skipped', air: 'done' }, 'On air · share the viewer link');
    $('audioStatus').textContent = audioTrack ? `${audioLabel} · live` : 'Video only · audio off';
    $('muteAudio').disabled = !audioTrack;
    $('muteAudio').textContent = 'Mute';
    $('muteAudio').setAttribute('aria-pressed', 'false');
    await window.chdss.setSharing(true);
    if (!stream) return;
    const actual = videoTrack.getSettings();
    note(`share started: ${$('source').value.split(':')[0]} ${actual.width ?? '?'}x${actual.height ?? '?'} @ ${$('frameRate').value} fps, cap ${$('bitrate').value} bps, audio ${audioTrack ? audioLabel : 'off'}`);
    startedAt = performance.now();
    void heartbeat();
    for (const id of [...waitingViewers]) {
      try { await createPeer(id); } catch (error) { removePeer(id); setError(`A LAN viewer could not connect: ${error.message}`); }
    }
    if (stream && remote.connected) {
      try { await remote.publish(stream, settings()); } catch (error) { setError(`LAN is live; Internet publishing failed: ${error.message}`); }
    }
  } catch (error) {
    captured?.getTracks().forEach(track => track.stop());
    starting = false;
    if (generation !== shareGeneration) return;
    note(`share could not start: ${error.message}`);
    await stopShare('start failed');
    if (error.name !== 'NotAllowedError') setError(error.message);
    else setError('Screen sharing was cancelled or denied. Allow screen and system-audio access, then try again.');
    setRoute({}, 'Fault · see alert');
  } finally { starting = false; if (!stream) lockCapture(false); }
}

function syncSpec() {
  const preset = $('preset').selectedOptions[0]?.textContent ?? 'Custom';
  const custom = presets[$('preset').value] && (settings().fps !== presets[$('preset').value].fps || Number($('bitrate').value) !== presets[$('preset').value].bitrate || $('quality').value !== String(presets[$('preset').value].height));
  scramble($('specTitle'), custom ? `${preset} · custom` : preset, { duration: 320 });
  $('capLabel').textContent = `Cap · ${formatBitrate(Number($('bitrate').value))}`;
  uplinkChart.ceiling = Number($('bitrate').value);
  uplinkChart.draw();
  if (!stream && !starting) setRoute();
}

function applyPreset() {
  const preset = presets[$('preset').value] ?? presets.balanced;
  $('quality').value = String(preset.height);
  $('frameRate').value = String(preset.fps);
  $('bitrate').value = String(preset.bitrate);
  try { localStorage.setItem('chdss-preset', $('preset').value); } catch { /* Preferences are optional. */ }
  syncSpec();
}

function selectNetworkAddress() {
  $('viewerUrl').value = $('networkAdapter').selectedOptions[0]?.dataset.url ?? '';
  $('copyUrl').disabled = !$('viewerUrl').value;
  try { localStorage.setItem('chdss-network', $('networkAdapter').value); } catch { /* No invitation token is persisted. */ }
}

function refreshViewerLinks(details) {
  let selected = $('networkAdapter').value;
  if (!selected) { try { selected = localStorage.getItem('chdss-network'); } catch { /* Optional preference. */ } }
  const addresses = details.networkAddresses ?? details.viewerUrls.map(url => ({ adapter: 'Network', address: new URL(url).hostname, url }));
  $('networkAdapter').replaceChildren(...addresses.map(entry => {
    const option = new Option(`${entry.address} · ${entry.adapter}`, JSON.stringify([entry.adapter, entry.address]));
    option.dataset.url = entry.url;
    return option;
  }));
  if ([...$('networkAdapter').options].some(option => option.value === selected)) $('networkAdapter').value = selected;
  selectNetworkAddress();
}

async function refreshNetworks() {
  $('refreshNetworks').disabled = true;
  try { refreshViewerLinks(await window.chdss.details()); }
  catch { setError('Could not refresh network addresses. The existing invitation has not changed. Try again.'); }
  finally { $('refreshNetworks').disabled = false; }
}

async function endInternet() {
  if (remoteBusy) return;
  remoteBusy = true;
  $('remoteDisconnect').disabled = true;
  try {
    await remote.disconnect();
    await window.chdss.endRelay();
    relaySessionOpen = false;
    $('remoteInvite').classList.add('hidden');
    $('streamPassword').value = '';
    $('remoteViewerUrl').value = '';
    $('remoteDisconnect').classList.add('hidden');
    $('remoteStatus').textContent = 'Internet session ended. The password is no longer valid.';
  } catch (error) { setError(`Upload stopped, but the server has not confirmed revocation. Retry End Internet session. ${error.message}`); }
  finally {
    remoteBusy = false;
    $('remoteDisconnect').disabled = false;
    $('remoteConnect').disabled = relaySessionOpen;
  }
}

async function connectInternet() {
  if (remoteBusy || relaySessionOpen) return;
  let origin;
  try { origin = relayOrigin($('serverUrl').value); } catch (error) { setError(error.message); return; }
  remoteBusy = true;
  $('remoteConnect').disabled = true;
  $('remoteStatus').textContent = 'Creating private session…';
  try {
    relaySessionOpen = true;
    relayHost = new URL(origin).host;
    $('remoteDisconnect').classList.remove('hidden');
    const session = await window.chdss.createRelay(origin, $('publisherKey').value);
    $('publisherKey').value = '';
    await remote.connect(session);
    $('remoteViewerUrl').value = session.viewerUrl;
    $('streamPassword').value = session.password;
    $('streamPassword').type = 'password';
    $('remoteInvite').classList.remove('hidden');
    if (stream) await remote.publish(stream, settings());
  } catch (error) {
    await remote.disconnect().catch(() => {});
    setError(`Internet connection failed. LAN is unaffected. ${error.message}`);
    $('remoteStatus').textContent = 'Connection failed. End this session before retrying.';
  } finally { remoteBusy = false; $('remoteConnect').disabled = relaySessionOpen; }
}

function flash(button, text, reset) {
  button.textContent = text;
  setTimeout(() => { button.textContent = reset; }, 1200);
}

async function initialize() {
  if (!window.chdss) throw new Error('The desktop bridge did not load. Open CHDSS.app / the portable executable, not host.html in a browser.');
  boot();
  const filter = screenFilter($('fxToggle'));
  $('fxToggle').onclick = () => filter.toggle();
  details = await window.chdss.details();
  token = details.hostToken;
  diagnosing = Boolean(details.diagnostics);
  document.body.classList.add(`platform-${details.platform}`);
  $('versionLabel').textContent = diagnosing ? `CHDSS ${details.version ?? ''} · diagnostics build · session logged` : `CHDSS ${details.version ?? ''} · private · no trackers`;
  if (diagnosing) {
    $('versionLabel').title = `This build records what it does in ${details.diagnostics}. Help → Show Diagnostics Log opens it.`;
    diag(`studio ready: ${navigator.userAgent}`);
    document.addEventListener('visibilitychange', () => diag(`studio window is now ${document.visibilityState}`));
    // Headphones plugged in or a device switched: a frequent moment for audio to change or stop.
    navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        diag(`audio devices changed: ${devices.filter(device => device.kind === 'audiooutput').length} outputs, ${devices.filter(device => device.kind === 'audioinput').length} inputs`);
      } catch { diag('audio devices changed'); }
    });
  }
  $('shareShortcut').textContent = details.platform === 'darwin' ? '⌘⇧S' : 'Ctrl⇧S';
  // A decorative per-launch label; deliberately unrelated to any pairing secret.
  const label = `CH-${String(details.version ?? '3').split('.')[0]}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  $('specCode').textContent = label;
  barcode($('specBarcode'), label);
  viewerFlaps.set(0);
  refreshViewerLinks(details);
  $('networkAdapter').onchange = selectNetworkAddress;
  $('refreshNetworks').onclick = refreshNetworks;
  $('permissionNotice').classList.toggle('hidden', details.screenPermission === 'granted');
  try { const saved = localStorage.getItem('chdss-preset'); if (presets[saved]) $('preset').value = saved; } catch { /* Optional preference. */ }
  applyPreset();
  $('preset').onchange = applyPreset;
  for (const id of ['quality', 'frameRate', 'bitrate']) $(id).onchange = syncSpec;
  $('source').onchange = () => { $('sourceSummary').textContent = $('source').selectedOptions[0]?.textContent ?? 'Select a source'; $('shareButton').disabled = !$('source').value; setRoute(); };
  $('refreshSources').onclick = refreshSources;
  $('permissions').onclick = () => window.chdss.openPermissions();
  $('shareButton').onclick = startShare;
  $('stopButton').onclick = stopShare;
  $('copyUrl').onclick = async () => { await window.chdss.copy($('viewerUrl').value); flash($('copyUrl'), 'Copied', 'Copy'); };
  $('muteAudio').onclick = () => {
    const track = stream?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    remote.setAudioEnabled(track.enabled);
    $('muteAudio').textContent = track.enabled ? 'Mute' : 'Unmute';
    $('muteAudio').setAttribute('aria-pressed', String(!track.enabled));
    $('audioPanel').classList.toggle('muted', !track.enabled);
    $('audioStatus').textContent = `${audioLabel} · ${track.enabled ? 'live' : 'muted'}`;
  };
  for (const [id, internet] of [['modeLan', false], ['modeInternet', true]]) $(id).onclick = () => {
    $('modeLan').setAttribute('aria-pressed', String(!internet));
    $('modeInternet').setAttribute('aria-pressed', String(internet));
    $('lanPanel').classList.toggle('hidden', internet);
    $('internetPanel').classList.toggle('hidden', !internet);
  };
  $('remoteConnect').onclick = connectInternet;
  $('remoteDisconnect').onclick = endInternet;
  $('revealPassword').onclick = () => { const visible = $('streamPassword').type === 'password'; $('streamPassword').type = visible ? 'text' : 'password'; $('revealPassword').textContent = visible ? 'Hide' : 'Show'; $('revealPassword').setAttribute('aria-pressed', String(visible)); };
  $('copyInvite').onclick = async () => { await window.chdss.copy(`Watch my CHDSS stream: ${$('remoteViewerUrl').value}\nPassword: ${$('streamPassword').value}`); flash($('copyInvite'), 'Invitation copied', 'Copy invite & password'); };
  window.chdss.onCommand(command => {
    if (command === 'refresh-sources') void refreshSources();
    if (command === 'toggle-sharing') void (stream ? stopShare('by the host (shortcut)') : startShare());
    if (command.startsWith('window-')) setWindowState(command.slice('window-'.length));
  });
  addEventListener('resize', () => uplinkChart.draw());
  setInterval(() => { void heartbeat(); }, 1000);
  void heartbeat();
  connect();
  await refreshSources();
}

// Faults the studio itself runs into belong in the log of every build.
window.addEventListener('error', event => note(`studio error: ${event.message} (${String(event.filename ?? '').split('/').pop()}:${event.lineno ?? '?'})`));
window.addEventListener('unhandledrejection', event => note(`studio unhandled rejection: ${event.reason?.message ?? event.reason}`));
window.addEventListener('beforeunload', () => { closing = true; socket?.close(); stream?.getTracks().forEach(track => track.stop()); void remote.disconnect(); });
initialize().catch(error => setError(error.message));
