# macOS filtered audio

The bundled `chdss-audio` helper uses ScreenCaptureKit application-inclusion filters. Electron supplies video separately. Capture stdout contains only interleaved float32 little-endian, 48 kHz, two-channel PCM; JSON lifecycle messages go to stderr. No microphone is captured.

## Build and tests

Requirements for building: Xcode Command Line Tools with a current SDK, Swift compiler, macOS 14.2 or later. Portable application users need no compiler.

```sh
bash native/macos/build.sh arm64
bash native/macos/test.sh
python3 test/native-macos-cli.py
native/bin/darwin-arm64/chdss-audio --list
```

The build embeds `Info.plist` usage descriptions and ad-hoc signs the executable. Tests compile/run native policy, CoreMedia packed/planar PCM conversion, generation-gated atomic pipe writes, and the gapless stream handover. CLI tests accept a visible permission error as fail-closed behavior, not as proof of native audio isolation. They never grant/reset recording permission. CI excludes permission-sensitive CLI tests unless `CHDSS_NATIVE_CLI_TESTS=1`.

## Audio policy

- `--source window:123:0`: resolves CGWindowID 123 to its owning application and captures that application. Other windows/tabs in the same app may also be audible. Explicit Discord-window selection includes that application's audio; CHDSS self-capture is refused.
- `--source screen:0:0`: selects a display from its native ID or Electron display index and captures the allowlisted applications' audio, including off-screen application audio. Applications identified as Discord/Discord PTB/Canary/development, their app helpers, and CHDSS are excluded by application name, bundle identifier, executable path, and parent PID.
- The filter is an **inclusion snapshot**, not a system mix with a mutable blacklist. New applications are not captured until admitted by the next filtered configuration. A newly launched Discord app is never admitted.
- **Applications starting or quitting do not interrupt audio.** An application that quits simply stays in the running filter (a dead process is silent). When a new application appears, a second stream is started from a fresh snapshot *beside* the live one; after it has delivered a second of uninterrupted audio the output switches to it at an exact frame and the old stream stops. The live stream cannot contain the new application meanwhile, so the inclusion guarantee holds throughout. A new application becomes audible roughly three seconds after it opens a window. (Earlier versions tore the stream down on every launch or exit, including the system's own view services, and lost well over a second of audio each time.)
- If a process ever takes over the PID of an admitted application (checked by process start time every second, and at once on a launch notification), audio is silenced immediately and capture is rebuilt from a fresh snapshot.
- The application list is re-read when the set of window-owning processes changes, and every 10 seconds regardless, instead of four times a second.
- **Interruptions heal.** A stream the system stops, a busy capture service or a display that is waking up is retried with the same policy while the helper reports `{"type":"status","state":"recovering"}` and later `"live"`; CHDSS shows *reconnecting…* and keeps the broadcast up. Only when capture cannot be restored for 30 seconds does the helper give up, and CHDSS then relaunches it a few times before ending the share.
- A closed window, an exited or changed owning application, a missing permission, capture stopped from the macOS screen-recording menu, or a broken pipe ends capture for good. These errors carry a `code` (`source-gone`, `permission`, `stopped-by-user`, `pipe`) so CHDSS does not retry them. There is no unfiltered fallback.
- A stream that has just started first hands over up to three seconds of older audio. Audio more than half a second old is dropped: viewers would otherwise hear a scrap of the past at the start of a share.
- PCM pipe writes are nonblocking/frame-aligned; overload drops chunks rather than creating unbounded delay. Parent IPC and renderer queues are also bounded.
- Stdin EOF and SIGINT/SIGTERM/SIGHUP stop the helper. Stale stream-generation callbacks cannot reopen a stopped stream. `SIGUSR1` makes the helper treat its live stream as stopped by the system, to exercise recovery.
- The helper opts out of App Nap while capturing: a windowless process is otherwise throttled when CHDSS is in the background.

ScreenCaptureKit filters audio at application granularity, not an individual tab/window. Discord in a browser cannot be separately identified. Use the native Discord desktop app while sharing.

## Permission and signing

Grant CHDSS Screen & System Audio Recording access and restart it. The packaged app is ad-hoc signed, not notarized. Replacing it changes the code signature, so an old enabled privacy entry can coexist with a denied replacement. If necessary remove the old entry and add the new `.app`. A helper/source launch may be attributed to the parent app or terminal. The helper deliberately refuses to bypass or reset TCC.

## Real-machine acceptance gate

Policy/conversion tests and a successfully compiled binary do not prove the ScreenCaptureKit audio association on a particular macOS version. Before calling native isolation verified:

1. Play distinct test tones in two independent applications and Discord.
2. Share one application's window; confirm only that application's tone is present in the decoded viewer audio.
3. Share a display; confirm both ordinary application tones are present and the Discord tone is absent.
4. Start/restart Discord during capture and repeat the absence check.
5. Close the selected window; confirm sharing stops. Stop/re-share and verify helper cleanup.
6. While sharing a display with audio playing, launch and quit several applications; confirm viewers hear no dropout, and that a newly launched application becomes audible within a few seconds.

On the development Mac, permission-sensitive testing returned a JSON recording-permission denial and zero PCM. The packaged app launched, rendered the controls, and exposed its healthy signaling server, but real native audio-isolation acceptance remains outstanding. The release is therefore a pre-release.
