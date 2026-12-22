# Windows filtered audio

The bundled x64 `chdss-audio.exe` uses WASAPI **process-loopback include-tree activation**. It never captures an endpoint-wide mix and never falls back to one. Windows 11 and **updated Windows 10 version 2004 / build 19041 or later** are admitted to try capture. Successful native activation and format initialization, not the version check alone, determine availability.

Microsoft's API documentation lists build 20348. [OBS's maintained Windows audio registration](https://github.com/obsproject/obs-studio/blob/master/plugins/win-wasapi/plugin-main.cpp) explicitly notes earlier support and admits build 19041. CHDSS follows that admission threshold and preserves the activation failure path. Windows 10 22H2 / build 19045 is not prematurely rejected anymore. Unpatched/older systems or unsupported drivers still receive a clear error; video-only sharing remains available. There is no injected hook, virtual driver, or fallback to a mixed output-device capture. Windows 10 native capture has not been physically validated by this change; run the acceptance harness on the actual target.

## Build

Target-machine compiler requirements (not needed by portable users): Visual Studio 2022 C++ Build Tools, Windows SDK, CMake.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native/windows/build.ps1
native/bin/win32-x64/policy-tests.exe
```

CMake uses `/MT` on MSVC; llvm-mingw cross-builds statically link C++ support. Output imports Windows system/UCRT DLLs only, with no separately installed C++ runtime. The build also emits `chdss-test-tone.exe`, used only by native acceptance tests and not bundled in the application.

Cross-build on a Mac with an extracted llvm-mingw toolchain:

```sh
LLVM_MINGW=/absolute/path/to/llvm-mingw python3 native/windows/build-cross.py
```

The cross-build first compiles and executes the same C++ policy tests on the host. That validates policy/mixing logic, not Windows WASAPI execution. Native CI compiles on Windows and runs the C++ policy tests too.

## Protocol and scope

- `--list`: stdout JSON containing actual windows, decimal native window IDs, owning PIDs, resolved application roots, and executable paths.
- `--source window:123:0`: HWND 123 determines the selected owning application. Same-executable-path ancestors with trustworthy creation times resolve its application root, so browser/Electron audio utility siblings are captured without broadening to Explorer or launchers. This is **application process-tree audio**, not general per-window/per-tab audio isolation.
- `--diagnostics` (after `--source …`): additionally reports every step as `{"type":"log","message":"…"}` lines on stderr: Windows version, output devices and their formats, the applications that are playing and which of them are captured or why not, each stream that opens, breaks or closes, slow passes, silences longer than three seconds, and a summary every five seconds (packets, levels, timestamp corrections per application). The diagnostics build of CHDSS passes this flag and writes the lines into its session log. Without the flag the helper prints nothing extra.
- `--source screen:0:0`: enumerates active render sessions and captures only allowed application roots. Discord desktop executables/descendants and CHDSS are excluded. Overlapping trees are deduplicated before timestamp-aligned mixing. Unknown/protected/ambiguous sessions and system-sound sessions are omitted rather than captured with an unsafe fallback.
- Capture stdout: raw interleaved float32 little-endian stereo PCM at 48 kHz. Windows is explicitly requested to perform conversion/remixing to that format. JSON `ready` and `error` messages go to stderr.
- Process identities include executable path and creation time. Ages, parents and executable names are read from the system process list for **every** process, including the system services an ordinary user may not open; a parent link only counts when the parent is older than the child. Exclusion history follows Discord children across parent exit/PID reuse. New allowed sessions are discovered about every 250 ms; process-tree safety is checked for every output quantum before it is sent. Trees containing a live unknown or excluded descendant are not admitted.
- Earlier builds only knew the age of processes they could open. A system service that reused the PID of an application's exited parent (or of `userinit`, Explorer's parent) then looked like an unverifiable ancestor, and that application, or everything started from Explorer, lost its audio silently and for good; Store apps, which a service starts, were never captured. Each pass also cost time quadratic in the number of processes ever seen, and a pass longer than the 100 ms lookahead emits nothing. Both made audio disappear after a while on some machines.
- An application that is captured stays captured while it remains eligible, even when it is silent for a moment, so the start of each sound is no longer clipped by a re-activation.
- Within a run, a stream's packets are laid end to end; device timestamps only place the start of a run and detect real gaps. A stream whose timestamps arrive behind the output, jump, or are flagged unreliable by the device is re-anchored on arrival time instead of being discarded as stale (which previously silenced it for the rest of the share).
- Output is paced by a capture clock with a 50 ms timestamp-aligned lookahead. It emits every due 10 ms block, but never audio captured after the latest exclusion check, so a newly excluded process cannot leak audio regardless of the lookahead. Slow passes (Windows 10's default ~15.6 ms timer, process snapshots, activating a newly audible application) catch up; a stall over 100 ms skips the stale audio (a brief gap) instead of emitting it late or stopping the share. The renderer's playback buffer then removes any delay that nothing needs, so delay cannot accumulate.
- **Nothing slow happens on the thread that delivers audio.** Opening an application's stream (20 to 200 ms, sometimes more) and asking the devices for their audio sessions have threads of their own. Earlier versions did both in the loop, so everyone's sound paused each time another application started to play; the lookahead was 100 ms to hide part of that. A stream that finished opening only joins the mix after the next exclusion check confirms that it is still the same process and still allowed.
- The process list is checked every 15 ms, but only examined again when a process started or ended. The loop itself runs every 5 ms on a high-resolution timer (Windows 10 version 1803 and newer; the ordinary 15.6 ms timer otherwise).
- The audio threads register with the multimedia scheduler (`avrt.dll`), so a game that uses every core does not starve them, and the helper opts out of Windows 11's power throttling of programs without a window.
- Applications that are too loud together are turned down for as long as that lasts, instead of having their peaks cut off.
- Closing/replacing the selected window or the application exiting ends capture for good (error `code` `source-gone`). Other failures heal: in a screen share, an application whose loopback cannot be opened or breaks is retried with a growing delay without touching the others; a failing session enumeration keeps the previous list; a slow consumer loses the oldest audio instead of ending capture. If the helper itself exits unexpectedly, CHDSS relaunches it a few times before ending the share. Stdin EOF, CTRL_BREAK/console shutdown and signals clean up native capture. No microphone is captured.

Discord hosted in a browser is indistinguishable from other audio in the same browser process tree. Use the Discord desktop application while sharing. Selecting Discord itself as the window intentionally selects its application audio.

## Capture-loop test

`native/bin/win32-x64/loop-tests.exe` runs the helper's real loop, on real Windows processes, timers, threads and pipes, against simulated audio devices: even delivery and the age of the audio, an application whose stream takes 400 ms to open while devices answer slowly, a Discord process that must never be opened, a stream that breaks and returns, a window that closes, and stopping while a stream is still opening. It needs no audio device, takes about 20 seconds, and is run by CI. It does not replace the acceptance tests below: real process loopback is not involved.

## Native acceptance tests

Run on a Windows machine with an active audio output device:

```powershell
py test/native-windows-isolation.py --bin-dir native/bin/win32-x64 --require-native --json-report native/windows/build-vs/isolation.json
```

The harness uses real WASAPI-rendered sine tones from independent test executables and verifies spectral presence/absence in actual captured PCM. It covers selected-app audio siblings versus unrelated apps, Discord/variants/children exclusion, new allowed and excluded processes while sharing, stdin EOF during startup, invalid sources, and CTRL_BREAK cleanup. The Discord-labelled executables exercise the process identity policy; this is separate from manually testing the real Discord client.

Without `--require-native`, non-Windows hosts report skipped tests with `nativeAudioVerified:false`. Skips are not a passing native-capture gate. The development Windows PC was unreachable over SSH, so no physical Windows audio-isolation run was completed for this pre-release. The process-lineage and timeline rework was verified by the policy tests on the build host and compiled for Windows; it has **not** yet been run on a physical Windows 10 or 11 machine.
