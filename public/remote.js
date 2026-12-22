import { degradationFor } from './webrtc.js';

export class RelayPublisher {
  #room;
  #sdk;
  #tracks = [];
  #generation = 0;
  #load;
  #state;
  constructor(onState, load = () => import('./vendor/livekit-client.js')) { this.#state = onState; this.#load = load; }
  get connected() { return Boolean(this.#room); }
  get viewers() { return this.#room?.remoteParticipants.size ?? 0; }

  async connect(session) {
    if (!session?.token || new URL(session.url).protocol !== 'wss:') throw new Error('The server did not return a secure media endpoint.');
    this.#sdk = await this.#load();
    const { Room, RoomEvent } = this.#sdk;
    // No dynacast: it pauses the upload while nobody watches, so the first viewer of a session met a
    // cold encoder and bandwidth estimate. A broadcast keeps its feed warm.
    const room = new Room({ adaptiveStream: true, dynacast: false, disconnectOnPageLeave: true });
    for (const event of [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected]) {
      if (event) room.on(event, () => this.#state('connected', this.viewers));
    }
    if (RoomEvent.Reconnecting) room.on(RoomEvent.Reconnecting, () => this.#state('reconnecting', this.viewers));
    if (RoomEvent.Reconnected) room.on(RoomEvent.Reconnected, () => this.#state('connected', this.viewers));
    if (RoomEvent.Disconnected) room.on(RoomEvent.Disconnected, () => {
      if (this.#room === room) { this.#room = null; this.#tracks.forEach(track => track.stop()); this.#tracks = []; this.#state('disconnected', 0); }
    });
    this.#room = room;
    try { await room.connect(session.url, session.token, { autoSubscribe: false }); }
    catch (error) { await this.disconnect(); throw error; }
    this.#state('connected', this.viewers);
  }

  async publish(stream, { bitrate, fps, hint }) {
    if (!this.#room) return;
    await this.unpublish();
    const room = this.#room;
    const generation = ++this.#generation;
    const { Track } = this.#sdk;
    try {
      for (const original of stream.getTracks()) {
        if (generation !== this.#generation || room !== this.#room) return;
        const track = original.clone();
        this.#tracks.push(track);
        await room.localParticipant.publishTrack(track, {
          source: track.kind === 'video' ? Track.Source.ScreenShare : Track.Source.ScreenShareAudio,
          // LiveKit ignores videoEncoding for screen shares and falls back to 2.5 Mbps at 15 fps;
          // screenShareEncoding is the option that carries the chosen quality (and its start bitrate).
          // VP8 on purpose: VP9 fell to 12-22 fps here whenever a page scrolled, and LiveKit negotiates
          // H.264 only in the profile that Chromium encodes in software.
          videoCodec: 'vp8', simulcast: false,
          screenShareEncoding: { maxBitrate: bitrate, maxFramerate: fps, priority: 'high' },
          videoEncoding: { maxBitrate: bitrate, maxFramerate: fps, priority: 'high' },
          degradationPreference: degradationFor(hint),
          audioPreset: { maxBitrate: 192_000 }, dtx: false, red: true, forceStereo: true
        });
        if (generation !== this.#generation || room !== this.#room) {
          track.stop();
          await room.localParticipant.unpublishTrack(track, false);
          return;
        }
      }
    } catch (error) { if (generation === this.#generation) await this.unpublish(); throw error; }
  }

  /** Outbound byte counters keyed by RTP stream, for the studio's uplink meter. */
  async bytesSent() {
    const counters = new Map();
    const publications = this.#room?.localParticipant?.trackPublications?.values() ?? [];
    for (const publication of publications) {
      const report = await publication.track?.sender?.getStats?.();
      report?.forEach(stat => { if (stat.type === 'outbound-rtp') counters.set(stat.id, stat.bytesSent ?? 0); });
    }
    return counters;
  }

  /** Diagnostics build: the full statistics of every published track. */
  async reports() {
    const list = [];
    for (const publication of this.#room?.localParticipant?.trackPublications?.values() ?? []) {
      const report = await publication.track?.sender?.getStats?.();
      if (report) list.push(report);
    }
    return list;
  }

  setAudioEnabled(enabled) { for (const track of this.#tracks) if (track.kind === 'audio') track.enabled = enabled; }

  async unpublish() {
    ++this.#generation;
    const tracks = this.#tracks.splice(0);
    await Promise.all(tracks.map(async track => {
      track.stop();
      await this.#room?.localParticipant.unpublishTrack(track, false);
    }));
  }

  async disconnect() {
    try { await this.unpublish(); }
    finally {
      const room = this.#room;
      this.#room = null;
      await room?.disconnect();
      this.#state('disconnected', 0);
    }
  }
}
