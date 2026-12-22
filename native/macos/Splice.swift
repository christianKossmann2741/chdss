import Foundation

/// Audio that is too old to be worth sending. The studio never plays with more than 300 ms of delay,
/// and capture stalls of up to about that length are ordinary: what they hold back still counts.
enum StaleAudio {
    static let limit = 0.5
    static func isStale(end: Double, now: Double) -> Bool { now - end > limit }
}

/// Routes PCM from capture streams to the output pipe.
///
/// One stream is live. A replacement (built from a newer application snapshot) can warm up beside it
/// and take over at an exact frame, so admitting a newly launched application costs no audio. Before
/// this, every application launch or exit tore the stream down and lost well over a second of sound.
///
/// Positions are frames at 48 kHz on the capture clock (sample-buffer presentation time), which both
/// streams share. All methods are safe to call from any thread.
final class StreamSplice: @unchecked Sendable {
    /// A replacement must deliver this much uninterrupted audio first: a fresh stream often restarts
    /// its audio session (a ~0.2 s hole) shortly after it starts.
    static let settleFrames: Int64 = 48_000
    /// Timestamp jitter between consecutive buffers that still counts as uninterrupted.
    static let tolerance: Int64 = 96
    /// The replacement's audio waits at most this long for the live stream to reach the handover.
    static let maxHeldFrames = 24_000
    /// Two streams further apart than this are not on a shared clock: never wait for one to "catch up".
    static let maxClockSkew: Int64 = 96_000

    private let lock = NSLock()
    private let gate: CaptureGate
    private let write: (Data, UUID) throws -> Void
    private let promoted: (UUID) -> Void
    private var live: UUID?
    private var liveEnd = Int64.min      // end of the audio written so far
    private var liveFloor = Int64.min    // the live stream must not repeat anything before this
    private var pending: UUID?
    private var pendingRun = Int64.min   // first frame of the replacement's uninterrupted run
    private var pendingEnd = Int64.min
    private var handoff: Int64?
    private var held: [(start: Int64, data: Data)] = []
    private var heldFrames = 0

    /// `promoted` receives the token of the stream that was replaced. It runs with the lock held:
    /// hop to another queue before calling back in.
    init(gate: CaptureGate, write: @escaping (Data, UUID) throws -> Void, promoted: @escaping (UUID) -> Void) {
        self.gate = gate; self.write = write; self.promoted = promoted
    }

    var liveToken: UUID? { lock.lock(); defer { lock.unlock() }; return live }

    /// Nothing was audible: this stream is live immediately.
    func activate(_ token: UUID) {
        lock.lock(); defer { lock.unlock() }
        clearPending()
        live = token; liveEnd = .min; liveFloor = .min
        gate.open(for: token)
    }

    /// Warm a replacement beside the live stream. It takes over by itself once it has settled.
    func prepare(_ token: UUID) {
        lock.lock(); defer { lock.unlock() }
        clearPending()
        pending = token
    }

    /// A stream ended. If it was live and a replacement is warming, the replacement takes over now.
    func drop(_ token: UUID) {
        lock.lock(); defer { lock.unlock() }
        if token == pending { clearPending(); return }
        guard token == live else { return }
        if pending != nil { try? promote() } else { live = nil; gate.close(for: token) }
    }

    /// Silence everything immediately. Buffers already queued by any stream are discarded.
    func reset() {
        lock.lock(); defer { lock.unlock() }
        clearPending()
        live = nil
        gate.close()
    }

    func submit(_ token: UUID, start: Int64, data: Data) throws {
        lock.lock(); defer { lock.unlock() }
        let frames = Int64(data.count / 8)
        guard frames > 0 else { return }
        if token == live { try submitLive(token, start: start, data: data, frames: frames) }
        else if token == pending { try submitPending(token, start: start, data: data, frames: frames) }
    }

    private func submitLive(_ token: UUID, start: Int64, data: Data, frames: Int64) throws {
        var start = start, data = data
        let end = start + frames
        if liveFloor != .min, liveFloor - start > Self.maxClockSkew { liveFloor = .min }
        if start < liveFloor {
            // The stream this one replaced already played these frames.
            let skip = min(end, liveFloor) - start
            data = data.dropFirst(Int(skip) * 8); start += skip
        }
        if let handoff {
            if start < handoff, !data.isEmpty {
                let keep = min(end, handoff) - start
                try write(data.prefix(Int(keep) * 8), token)
                liveEnd = start + keep
            }
            if end >= handoff { try promote() }
        } else if !data.isEmpty {
            try write(data, token)
            liveEnd = end
        }
    }

    private func submitPending(_ token: UUID, start: Int64, data: Data, frames: Int64) throws {
        let end = start + frames
        if pendingEnd == .min || abs(start - pendingEnd) > Self.tolerance { pendingRun = start }
        pendingEnd = end
        guard live != nil else {
            // The live stream is gone: do not make listeners wait for the settle period.
            try promote()
            try submitLive(token, start: start, data: data, frames: frames)
            return
        }
        if let handoff {
            guard end > handoff else { return }
            let skip = max(0, handoff - start)
            held.append((start + skip, data.dropFirst(Int(skip) * 8)))
            heldFrames += Int(frames - skip)
            // The live stream stalled before the handover: take over rather than fall behind.
            if heldFrames > Self.maxHeldFrames { try promote() }
        } else if end - pendingRun >= Self.settleFrames {
            // Hand over where both streams have delivered; on clocks that disagree, hand over here.
            let aligned = liveEnd != .min && abs(liveEnd - end) <= Self.maxClockSkew
            handoff = aligned ? max(liveEnd, end) : end
            if !aligned || liveEnd >= end { try promote() }
        }
    }

    private func promote() throws {
        guard let next = pending else { return }
        let previous = live
        let floor = handoff ?? liveEnd
        let waiting = held
        clearPending()
        live = next; liveFloor = floor
        gate.open(for: next)
        if let previous { promoted(previous) }
        for item in waiting {
            try write(item.data, next)
            liveEnd = item.start + Int64(item.data.count / 8)
        }
        liveEnd = max(liveEnd, floor)
    }

    private func clearPending() {
        pending = nil; pendingRun = .min; pendingEnd = .min
        handoff = nil; held.removeAll(); heldFrames = 0
    }
}
