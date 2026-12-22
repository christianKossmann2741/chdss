import Foundation

/// Stereo float32 frames whose left sample is the frame index, so the output shows exactly which
/// frames were written, by whom, and in what order.
func pcm(_ range: Range<Int64>) -> Data {
    var samples: [Float] = []
    for frame in range { samples.append(Float(frame)); samples.append(0) }
    return samples.withUnsafeBytes { Data($0) }
}
func frames(_ data: Data) -> [Int64] {
    data.withUnsafeBytes { raw in stride(from: 0, to: raw.count, by: 8).map { Int64(raw.loadUnaligned(fromByteOffset: $0, as: Float.self)) } }
}

final class Recorder {
    var written: [(token: UUID, frames: [Int64])] = []
    var retired: [UUID] = []
    let gate = CaptureGate()
    lazy var splice = StreamSplice(gate: gate, write: { [unowned self] data, token in
        precondition(self.gate.permits(token), "A stream wrote without holding the gate")
        self.written.append((token, frames(data)))
    }, promoted: { [unowned self] old in self.retired.append(old) })
    var all: [Int64] { written.flatMap(\.frames) }
    func feed(_ token: UUID, _ range: Range<Int64>, block: Int64 = 960) throws {
        var start = range.lowerBound
        while start < range.upperBound {
            let end = min(start + block, range.upperBound)
            try splice.submit(token, start: start, data: pcm(start..<end)); start = end
        }
    }
}

@main
struct SpliceTests {
    static func main() throws {
        let settle = StreamSplice.settleFrames
        do { // The backlog a new stream starts with is dropped; an ordinary stall is not.
            assert(StaleAudio.isStale(end: 100, now: 103) && StaleAudio.isStale(end: 100, now: 100.6))
            assert(!StaleAudio.isStale(end: 100, now: 100.35) && !StaleAudio.isStale(end: 100, now: 100.02))
            assert(!StaleAudio.isStale(end: 100, now: 99.9), "A clock that disagrees slightly is not a reason to drop audio")
            print("PASS audio nobody can use any more is dropped")
        }
        do { // A cold stream is audible at once; unknown streams never are.
            let r = Recorder(), a = UUID()
            try r.splice.submit(a, start: 0, data: pcm(0..<960))
            assert(r.all.isEmpty && !r.gate.permits(a))
            r.splice.activate(a)
            try r.feed(a, 0..<1920)
            assert(r.all == Array(0..<1920) && r.gate.permits(a))
            try r.splice.submit(UUID(), start: 1920, data: pcm(1920..<2880))
            assert(r.all.count == 1920)
            print("PASS cold stream is live immediately; unknown streams are ignored")
        }
        do { // Replacement ahead of the live stream: every frame exactly once, in order.
            let r = Recorder(), a = UUID(), b = UUID()
            r.splice.activate(a)
            try r.feed(a, 0..<9600)
            r.splice.prepare(b)
            try r.feed(b, 9000..<9000 + settle - 400, block: 1000)   // warming: nothing audible, not yet settled
            assert(r.all == Array(0..<9600) && r.retired.isEmpty && r.gate.permits(a))
            try r.feed(a, 9600..<50_000)                              // the live stream keeps playing meanwhile
            try r.feed(b, 9000 + settle - 400..<9000 + settle + 2600, block: 1000) // settles; its later audio is held
            assert(r.retired.isEmpty, "The replacement must wait for the live stream to reach the handover")
            try r.feed(a, 50_000..<70_000)                            // reaches the handover inside a block
            assert(r.retired == [a] && r.gate.permits(b) && !r.gate.permits(a))
            try r.feed(a, 70_000..<72_000)                            // late buffers of the old stream are dropped
            try r.feed(b, 9000 + settle + 2600..<80_000, block: 1000)
            assert(r.all == Array(0..<80_000), "Gapless and duplicate-free handover")
            assert(r.written.last!.token == b)
            print("PASS replacement ahead of the live stream hands over gaplessly")
        }
        do { // Replacement behind the live stream: it takes over at once and skips what was already played.
            let r = Recorder(), a = UUID(), b = UUID()
            r.splice.activate(a); r.splice.prepare(b)
            try r.feed(a, 0..<60_000)
            try r.feed(b, 1000..<1000 + settle, block: 1000)
            assert(r.retired == [a])
            try r.feed(b, 1000 + settle..<70_000, block: 1000)
            assert(r.all == Array(0..<70_000))
            print("PASS replacement behind the live stream never replays audio")
        }
        do { // An interruption while warming restarts the settle period.
            let r = Recorder(), a = UUID(), b = UUID()
            r.splice.activate(a); r.splice.prepare(b)
            try r.feed(a, 0..<4800)
            try r.feed(b, 0..<settle - 960)
            try r.feed(b, settle + 9600..<settle + 9600 + settle - 960) // a hole, then almost a full run again
            assert(r.retired.isEmpty, "A stream with a fresh hole has not settled")
            try r.feed(b, settle + 9600 + settle - 960..<settle + 9600 + settle)
            assert(r.retired == [a], "A full uninterrupted run after the hole settles the replacement")
            print("PASS a hole during warm-up restarts the settle period")
        }
        do { // The live stream dies: the replacement takes over without waiting to settle.
            let r = Recorder(), a = UUID(), b = UUID()
            r.splice.activate(a)
            try r.feed(a, 0..<4800)
            r.splice.prepare(b)
            try r.feed(b, 4000..<4960)
            r.splice.drop(a)
            assert(r.retired == [a] && r.gate.permits(b))
            try r.feed(b, 4960..<9600)
            // The replacement's buffer that arrived before the takeover is gone; nothing is ever replayed.
            assert(r.all == Array(0..<4800) + Array(4960..<9600), "Takeover continues without repeating audio")
            r.splice.drop(b)
            assert(r.splice.liveToken == nil && !r.gate.permits(b))
            print("PASS replacement takes over when the live stream ends")
        }
        do { // A live stream that stalls before the handover does not hold the replacement back forever.
            let r = Recorder(), a = UUID(), b = UUID()
            r.splice.activate(a); r.splice.prepare(b)
            try r.feed(a, 0..<960)
            try r.feed(b, 0..<settle)
            try r.feed(b, settle..<settle + Int64(StreamSplice.maxHeldFrames) + 1920)
            assert(r.retired == [a] && r.all.last == settle + Int64(StreamSplice.maxHeldFrames) + 1919)
            print("PASS stalled live stream cannot block the handover")
        }
        do { // Streams on unrelated clocks: hand over immediately instead of waiting or going silent.
            let r = Recorder(), a = UUID(), b = UUID()
            r.splice.activate(a); r.splice.prepare(b)
            try r.feed(a, 10_000_000..<10_009_600)
            try r.feed(b, 0..<settle)
            assert(r.retired == [a])
            try r.feed(b, settle..<settle + 4800)
            assert(r.all.suffix(4800) == ArraySlice(settle..<settle + 4800), "Audio continues on the new clock")
            let c = UUID()
            r.splice.prepare(c)
            r.splice.drop(b)                                   // live ends while its floor is far ahead of c's clock
            try r.feed(c, -5_000_000 ..< -4_995_200)
            assert(r.all.suffix(4800) == ArraySlice(-5_000_000 ..< -4_995_200))
            print("PASS mismatched stream clocks never cause silence")
        }
        do { // Reset silences everything; cancelled warm-ups leave the live stream untouched.
            let r = Recorder(), a = UUID(), b = UUID()
            r.splice.activate(a); r.splice.prepare(b)
            try r.feed(a, 0..<960)
            r.splice.drop(b)
            try r.feed(b, 0..<settle * 2)
            try r.feed(a, 960..<1920)
            assert(r.all == Array(0..<1920) && r.retired.isEmpty)
            r.splice.reset()
            try r.feed(a, 1920..<2880)
            assert(r.all.count == 1920 && !r.gate.permits(a) && r.splice.liveToken == nil)
            print("PASS reset is silent; a cancelled warm-up changes nothing")
        }
        do { // Admission decisions.
            let policy = ExclusionPolicy(selfPID: 99, ancestorPIDs: [100])
            let chrome = AppIdentity(pid: 7, name: "Chrome", bundleID: "com.google.Chrome", path: "/Applications/Chrome.app")
            let music = AppIdentity(pid: 8, name: "Music", bundleID: "com.apple.Music", path: "/System/Applications/Music.app")
            let discord = AppIdentity(pid: 9, name: "Discord", bundleID: "com.hnc.Discord", path: "/Applications/Discord.app")
            let plan = { (apps: [AppIdentity]) in try CapturePlan.make(source: .display(0), windows: [], apps: apps, displayIDs: [1], policy: policy) }
            let active = try plan([chrome])
            let decide = { (active: CapturePlan, admitted: [AppIdentity], running: [AppIdentity]) throws -> Admission in
                CapturePlan.admission(active: active, admitted: admitted, next: try plan(running), running: running)
            }
            let unchanged = try decide(active, [chrome], [chrome])
            assert(unchanged == .keep)
            let discordLaunched = try decide(active, [chrome], [chrome, discord])
            assert(discordLaunched == .keep, "A newly launched Discord changes nothing: it is never admitted")
            let musicLaunched = try decide(active, [chrome], [chrome, music])
            assert(musicLaunched == .admit)
            let both = try plan([chrome, music])
            let musicQuit = try decide(both, [chrome, music], [chrome])
            assert(musicQuit == .keep, "An application quitting must not interrupt audio")
            let reused = AppIdentity(pid: 8, name: "Discord", bundleID: "com.hnc.Discord", path: "/Applications/Discord.app")
            let pidReused = try decide(both, [chrome, music], [chrome, reused])
            assert(pidReused == .replace, "A reused PID that now belongs to Discord is silenced immediately")
            let renamed = AppIdentity(pid: 8, name: "Music", bundleID: "com.apple.Music", path: "/Applications/Other.app")
            let identityChanged = try decide(both, [chrome, music], [chrome, renamed])
            assert(identityChanged == .replace)
            let moved = try CapturePlan.make(source: .display(0), windows: [], apps: [chrome], displayIDs: [2], policy: policy)
            assert(CapturePlan.admission(active: active, admitted: [chrome], next: moved, running: [chrome]) == .admit)
            assert(HelperError.fatal("x", code: "source-gone").code == "source-gone" && HelperError.message("x").code == nil)
            print("PASS admission: quits keep, launches admit gaplessly, unsafe PIDs replace")
        }
    }
}
