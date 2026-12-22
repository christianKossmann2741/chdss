import Foundation
import AppKit
import ScreenCaptureKit
import CoreMedia
import CoreGraphics
import Darwin

// Each stream has its own token. The splice decides which stream is audible; buffers that belong
// to a stopped or replaced stream are never written.
final class AudioSink: NSObject, SCStreamOutput, SCStreamDelegate {
    let token: UUID
    private let splice: StreamSplice
    private let broken: (UUID, Error) -> Void
    private var next: Int64?
    private var rejected = 0
    /// `broken` reports a stream that ended or stopped producing usable audio. A fatal `HelperError`
    /// (the output pipe closed) ends the helper; anything else is rebuilt.
    init(token: UUID, splice: StreamSplice, broken: @escaping (UUID, Error) -> Void) {
        self.token = token; self.splice = splice; self.broken = broken
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio else { return }
        let pcm: Data
        do { pcm = try PCMCodec.read(sampleBuffer); rejected = 0 }
        catch {
            // One malformed buffer is skipped, not treated as the end of the broadcast.
            rejected += 1
            if rejected == 100 { broken(token, error) }
            return
        }
        let time = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        // A stream that has just started first hands over up to three seconds of older audio, all at
        // once. Nobody can use it any more: listeners would hear a scrap of the past, then a jump.
        if time.isNumeric, StaleAudio.isStale(end: time.seconds + Double(pcm.count / 8) / 48000,
                                              now: CMClockGetTime(CMClockGetHostTimeClock()).seconds) { return }
        let start = time.isNumeric ? Int64((time.seconds * 48000).rounded()) : (next ?? 0)
        next = start + Int64(pcm.count / 8)
        do { try splice.submit(token, start: start, data: pcm) }
        catch { splice.reset(); broken(token, error) }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) { broken(token, error) }
}

/// Start time of a process, which together with its PID identifies it for as long as it lives.
func processStart(_ pid: Int32) -> UInt64? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&name, 4, &info, &size, nil, 0) == 0, size > 0, info.kp_proc.p_pid == pid else { return nil }
    let time = info.kp_proc.p_starttime
    return UInt64(time.tv_sec) * 1_000_000 + UInt64(time.tv_usec)
}

@MainActor
final class CaptureController {
    private struct Session {
        let stream: SCStream
        let sink: AudioSink
        let token: UUID
        let plan: CapturePlan
        let admitted: [AppIdentity]
        let started: [Int32: UInt64]
    }
    /// Longest silence tolerated while capture is being re-established before the share is ended.
    private static let maxOutage: TimeInterval = 30
    /// Startup must succeed sooner: the app is waiting for `ready`.
    private static let startupGrace: TimeInterval = 8
    private static let minHandoffInterval: TimeInterval = 2
    private static let warmupTimeout: TimeInterval = 10

    private let source: CaptureSource
    nonisolated private let gate = CaptureGate()
    private let policy: ExclusionPolicy
    private let queue = DispatchQueue(label: "chdss.audio.pcm", qos: .userInteractive)
    private var writer: PCMWriter!
    private var splice: StreamSplice!
    private var live: Session?
    private var warming: Session?
    private var warmingSince = Date.distantPast
    private var lastHandoff = Date.distantPast
    private var owner: WindowIdentity?
    private var stopped = false
    private var sentReady = false
    private var reportedRecovering = false
    private var kicked = false
    private var mustRebuild = false
    private var outageSince: Date? = Date()
    private var lastProblem = "Capture did not start"
    /// Streams that broke before their start call had returned (so they were not yet live or warming).
    private var brokeWhileStarting: Set<UUID> = []
    private var windowOwners: Set<Int32> = []
    private var ticksSinceRefresh = 0
    private var observers: [NSObjectProtocol] = []
    private var signalSources: [DispatchSourceSignal] = []
    private var stdinSource: DispatchSourceRead?
    private var monitor: Task<Void, Never>?
    private var activity: NSObjectProtocol?

    init(source: CaptureSource) {
        self.source = source
        // Electron directly spawns this child. Excluding its PID additionally
        // protects dev-mode Electron, which may lack a CHDSS bundle identifier.
        policy = ExclusionPolicy(selfPID: getpid(), ancestorPIDs: [getppid()])
    }

    func run() throws {
        signal(SIGPIPE, SIG_IGN)
        let writer = try PCMWriter(fd: STDOUT_FILENO, gate: gate)
        self.writer = writer
        splice = StreamSplice(gate: gate, write: { data, token in try writer.write(data, token: token) },
            promoted: { [weak self] old in Task { @MainActor [weak self] in await self?.retire(old) } })
        // A windowless helper is a prime App Nap candidate; napping stalls timers and audio delivery.
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical],
            reason: "Capturing audio for a live broadcast")
        installLifetimeObservers()
        monitor = Task { @MainActor [weak self] in
            while let self, !self.stopped {
                await self.tick()
                // Poll once a second; sooner while silent or when an application event arrives.
                let waits = self.live == nil ? 3 : 10
                for _ in 0..<waits where !self.kicked && !self.stopped {
                    try? await Task.sleep(nanoseconds: 100_000_000)
                }
                self.kicked = false
            }
        }
    }

    private func installLifetimeObservers() {
        let center = NSWorkspace.shared.notificationCenter
        observers.append(center.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { [weak self] note in
            let pid = (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier
            MainActor.assumeIsolated { self?.applicationLaunched(pid) }
        })
        observers.append(center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.kicked = true }
        })
        for number in [SIGINT, SIGTERM, SIGHUP] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [weak self] in
                self?.gate.close()
                Task { @MainActor [weak self] in await self?.finish(error: nil) }
            }
            signalSources.append(source); source.resume()
        }
        // Diagnostics: SIGUSR1 treats the live stream as stopped by the system, exercising recovery.
        signal(SIGUSR1, SIG_IGN)
        let rebuild = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
        rebuild.setEventHandler { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, let token = self.live?.token else { return }
                await self.streamBroke(token, error: HelperError.message("Capture rebuild requested"))
            }
        }
        signalSources.append(rebuild); rebuild.resume()
        let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
        let flags = fcntl(STDIN_FILENO, F_GETFL)
        if flags >= 0 { _ = fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK) }
        input.setEventHandler { [weak self] in
            var bytes = [UInt8](repeating: 0, count: 256)
            let n = Darwin.read(STDIN_FILENO, &bytes, bytes.count)
            if n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR) {
                self?.gate.close()
                Task { @MainActor [weak self] in await self?.finish(error: nil) }
            }
        }
        stdinSource = input; input.resume()
    }

    /// A newly launched application is never in a running filter, so audio simply continues. The one
    /// exception is a process that took over the PID of an application the filter admits: silence
    /// immediately, before the next snapshot, and rebuild.
    private func applicationLaunched(_ pid: Int32?) {
        if let pid, admittedPIDs.contains(pid) { silence("An admitted process identifier was reused") }
        kicked = true
    }

    private var admittedPIDs: Set<Int32> {
        Set((live?.started.keys.map { $0 } ?? []) + (warming?.started.keys.map { $0 } ?? []))
    }

    private func silence(_ reason: String) {
        gate.close(); splice.reset()
        mustRebuild = true; lastProblem = reason
    }

    private func windowList() -> [[String: Any]] {
        CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    }

    private func verifyWindowLifetime(_ windows: [[String: Any]]) throws {
        guard let owner else { return }
        guard let running = NSRunningApplication(processIdentifier: owner.pid), !running.isTerminated else {
            throw HelperError.fatal("Selected window owning application exited", code: "source-gone")
        }
        guard windows.contains(where: {
            ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == owner.windowID &&
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == owner.pid
        }) else {
            throw HelperError.fatal("Selected window was closed", code: "source-gone")
        }
    }

    /// True when a process admitted by a running filter has been replaced by another one.
    private func admittedProcessReplaced() -> Bool {
        for session in [live, warming].compactMap({ $0 }) {
            for (pid, started) in session.started {
                if let now = processStart(pid), now != started { return true }
            }
        }
        return false
    }

    private func tick() async {
        guard !stopped else { return }
        do {
            let windows = windowList()
            try verifyWindowLifetime(windows)
            if admittedProcessReplaced() { silence("An admitted process identifier was reused") }
            // The splice is the truth about what is audible. Whatever the order in which stream
            // callbacks arrived, finish a handover it already made, and rebuild if nothing is playing.
            await completeHandoff()
            if live != nil, splice.liveToken == nil { mustRebuild = true }
            if mustRebuild { await teardown() }
            // The application list only changes when the set of window-owning processes does, which is
            // cheap to read. A full snapshot is taken on change, while silent, and every 10 s regardless.
            let owners = Set(windows.compactMap { ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value })
            ticksSinceRefresh += 1
            let handingOver = warming != nil
            if live != nil, !handingOver, owners == windowOwners, ticksSinceRefresh < 10 { return }
            // Remember this application set only once the filter matches it; otherwise look again.
            if try await refresh() { windowOwners = owners; ticksSinceRefresh = 0 }
            if live != nil { recovered() }
        } catch let error as HelperError where error.code != nil {
            await finish(error: error)
        } catch {
            await retryLater(error)
        }
    }

    /// Brings capture in line with the current applications. Returns false while work remains
    /// (a handover is under way or had to wait), so the caller looks again on the next tick.
    private func refresh() async throws -> Bool {
        let content = try await shareableContent()
        guard !stopped else { return true }
        let apps = content.applications.map { app -> AppIdentity in
            let running = NSRunningApplication(processIdentifier: app.processID)
            let path = [running?.bundleURL?.path, running?.executableURL?.path].compactMap { $0 }.joined(separator: " ")
            return AppIdentity(pid: app.processID, name: app.applicationName, bundleID: app.bundleIdentifier, path: path)
        }.sorted { $0.pid < $1.pid }
        let windows = content.windows.compactMap { window -> WindowIdentity? in
            guard let app = window.owningApplication else { return nil }
            return WindowIdentity(windowID: window.windowID, pid: app.processID)
        }
        // Keep the native order for Electron display indices. Audio scope is
        // application/global, not spatially limited to this display's pixels.
        let next: CapturePlan
        do {
            next = try CapturePlan.make(source: source, windows: windows, apps: apps,
                displayIDs: content.displays.map(\.displayID), policy: policy)
        } catch let error as HelperError where error.code == nil && owner == nil && !sentReady {
            if case .window = source { throw HelperError.fatal(error.localizedDescription, code: "source-gone") }
            throw error
        }
        if let owner, next.owner != owner {
            throw HelperError.fatal("Selected window owning application changed", code: "source-gone")
        }
        let allowed = apps.filter { next.allowedPIDs.contains($0.pid) }

        for session in [live, warming].compactMap({ $0 }) where
            CapturePlan.admission(active: session.plan, admitted: session.admitted, next: next, running: apps) == .replace {
            silence("An admitted application changed identity")
        }
        if mustRebuild { await teardown() }

        if let current = live {
            if let pending = warming {
                await completeHandoff()
                if warming != nil, Date().timeIntervalSince(warmingSince) > Self.warmupTimeout { await cancelWarmup(pending) }
                return false
            }
            guard CapturePlan.admission(active: current.plan, admitted: current.admitted, next: next, running: apps) == .admit else { return true }
            guard Date().timeIntervalSince(lastHandoff) >= Self.minHandoffInterval else { return false }
            // Make before break: the live stream keeps playing while its replacement warms up.
            let token = UUID()
            splice.prepare(token)
            warmingSince = Date()
            do {
                let session = try await start(token: token, plan: next, admitted: allowed, content: content)
                if brokeWhileStarting.remove(token) != nil {
                    try? await session.stream.stopCapture()
                    throw HelperError.message(lastProblem)
                }
                warming = session
            } catch { splice.drop(token); lastHandoff = Date(); throw error }
            // The replacement may already have taken over while it was still starting.
            await completeHandoff()
            return false
        }

        // Nothing is audible: start cold. The gate stays closed until this snapshot is confirmed.
        let token = UUID()
        let session = try await start(token: token, plan: next, admitted: allowed, content: content)
        guard !stopped else { return true }
        if brokeWhileStarting.remove(token) != nil {
            try? await session.stream.stopCapture()
            throw HelperError.message(lastProblem)
        }
        if admittedProcessReplaced(session) {
            try? await session.stream.stopCapture()
            throw HelperError.message("An application changed while capture was starting")
        }
        live = session; owner = next.owner; lastHandoff = Date()
        try verifyWindowLifetime(windowList())
        if !sentReady {
            status(["type": "ready", "sampleRate": 48000, "channels": 2, "scope": next.scope])
            sentReady = true
        }
        splice.activate(token)
        outageSince = nil
        return true
    }

    private func admittedProcessReplaced(_ session: Session) -> Bool {
        session.started.contains { pid, started in
            if let now = processStart(pid) { return now != started }
            return false
        }
    }

    private func start(token: UUID, plan: CapturePlan, admitted: [AppIdentity], content: SCShareableContent) async throws -> Session {
        guard let display = content.displays.first(where: { $0.displayID == plan.displayID }) else {
            throw HelperError.message("Selected display disappeared")
        }
        let included = content.applications.filter { plan.allowedPIDs.contains($0.processID) }
        guard !included.isEmpty else { throw HelperError.message("No eligible applications; refusing unfiltered capture") }
        // Intentionally use an INCLUSION snapshot, NOT a live display exclusion
        // filter. A newly launched Discord process is never in this snapshot,
        // even before NSWorkspace delivers its launch notification.
        let filter = SCContentFilter(display: display, including: included, exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.width = 2; config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.queueDepth = 3; config.showsCursor = false
        config.capturesAudio = true; config.sampleRate = 48000; config.channelCount = 2
        config.excludesCurrentProcessAudio = true
        if #available(macOS 15.0, *) { config.captureMicrophone = false }
        var started: [Int32: UInt64] = [:]
        for app in admitted { if let time = processStart(app.pid) { started[app.pid] = time } }
        brokeWhileStarting.removeAll()
        let sink = AudioSink(token: token, splice: splice) { [weak self] failed, error in
            Task { @MainActor [weak self] in await self?.streamBroke(failed, error: error) }
        }
        let stream = SCStream(filter: filter, configuration: config, delegate: sink)
        try stream.addStreamOutput(sink, type: .audio, sampleHandlerQueue: queue)
        // Required by ScreenCaptureKit on some OS versions; discard all video.
        try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        return Session(stream: stream, sink: sink, token: token, plan: plan, admitted: admitted, started: started)
    }

    /// The splice reports a switch to the replacement. The notification can arrive before the
    /// replacement's start call has even returned, so the handover is completed from the splice's
    /// state rather than from the order of callbacks.
    private func retire(_ old: UUID) async { await completeHandoff() }

    private func completeHandoff() async {
        guard !stopped, let replacement = warming, splice.liveToken == replacement.token else { return }
        let previous = live
        live = replacement; warming = nil; lastHandoff = Date(); outageSince = nil
        status(["type": "status", "state": "admitted", "applications": replacement.admitted.count])
        if let previous { try? await previous.stream.stopCapture() }
    }

    private func cancelWarmup(_ pending: Session) async {
        // Never cancel a replacement that is already the audible stream.
        guard warming?.token == pending.token, splice.liveToken != pending.token else { await completeHandoff(); return }
        splice.drop(pending.token)
        warming = nil; lastHandoff = Date()
        try? await pending.stream.stopCapture()
    }

    /// The system stopped a stream, or it stopped producing audio. Capture is rebuilt; the share goes on.
    private func streamBroke(_ token: UUID, error: Error) async {
        guard !stopped else { return }
        if let helper = error as? HelperError, helper.code != nil { await finish(error: helper); return }
        if (error as NSError).domain == SCStreamErrorDomain, (error as NSError).code == SCStreamError.Code.userStopped.rawValue {
            await finish(error: HelperError.fatal("Audio capture was stopped from the macOS screen-recording menu", code: "stopped-by-user"))
            return
        }
        lastProblem = error.localizedDescription
        if let current = live, current.token == token {
            splice.drop(token)
            if let replacement = warming { live = replacement; warming = nil; lastHandoff = Date() }
            else {
                live = nil; outageSince = Date()
                if sentReady, !reportedRecovering {
                    reportedRecovering = true
                    status(["type": "status", "state": "recovering", "message": lastProblem])
                }
            }
            try? await current.stream.stopCapture()
        } else if let pending = warming, pending.token == token {
            await cancelWarmup(pending)
        } else {
            brokeWhileStarting.insert(token)
        }
        kicked = true
    }

    private func teardown() async {
        mustRebuild = false
        splice.reset()
        let sessions = [live, warming].compactMap { $0 }
        live = nil; warming = nil
        if outageSince == nil { outageSince = Date() }
        for session in sessions { try? await session.stream.stopCapture() }
    }

    private func retryLater(_ error: Error) async {
        lastProblem = error.localizedDescription
        guard live == nil else { return } // Audio is still flowing; only the update failed. Try again next tick.
        let since = outageSince ?? Date()
        outageSince = since
        let limit = sentReady ? Self.maxOutage : Self.startupGrace
        if Date().timeIntervalSince(since) > limit {
            await finish(error: HelperError.message(sentReady ? "Filtered audio could not be restored: \(lastProblem)" : lastProblem))
        } else if sentReady, !reportedRecovering {
            reportedRecovering = true
            status(["type": "status", "state": "recovering", "message": lastProblem])
        }
    }

    private func recovered() {
        guard reportedRecovering else { return }
        reportedRecovering = false
        status(["type": "status", "state": "live"])
    }

    func finish(error: Error?) async {
        guard !stopped else { return }
        stopped = true; gate.close(); splice?.reset()
        monitor?.cancel(); stdinSource?.cancel()
        for source in signalSources { source.cancel() }
        for observer in observers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        if let error {
            var payload: [String: Any] = ["type": "error", "message": error.localizedDescription]
            if let code = (error as? HelperError)?.code { payload["code"] = code }
            status(payload)
        }
        let code: Int32 = error == nil ? 0 : 1
        // A broken system capture service must not leave a child alive forever.
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { Darwin.exit(code) }
        for session in [live, warming].compactMap({ $0 }) { try? await session.stream.stopCapture() }
        Darwin.exit(code)
    }
}
