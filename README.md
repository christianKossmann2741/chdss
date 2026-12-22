# Christian's Handy Dandy Screen Share

**CHDSS 4.0** is a private screen-and-audio sharing studio for Mac and Windows. Run the self-contained app, choose a screen or window, and invite browser viewers. **LAN is the default. Internet sharing is an explicit option through your own VPS**, with a random session password and no viewer accounts.

## What's new in 4.0: faster, lighter, sharper

- **The picture arrives almost at once on a local network.** The studio asks every viewer's browser to show each frame as soon as it is decoded, and sends a full-screen change (a slide, a new window) in a fraction of the time. Nothing has to be installed or set on the viewer's side.
- **Hardware video encoding.** The studio uses the graphics chip's HEVC or H.264 encoder when there is one, and AV1 or VP9 instead of VP8 otherwise. That is a clearly sharper picture at the same bitrate, for a fraction of the processor time, above all with several viewers. If an encoder produces nothing, or a viewer cannot decode it, CHDSS moves on to the next codec within seconds by itself. If a game keeps the graphics chip too busy to encode in time, the stream is eased to 30 FPS, then to a smaller size, instead of falling behind, and goes back up when there is room again. The Internet relay still receives VP8, which every browser plays and which kept the steadiest frame rate there.
- **Sound with less delay and fewer gaps.** Audio goes straight to the audio thread, so a busy studio window cannot interrupt it. Its buffer shrinks to a few milliseconds while audio arrives evenly and stretches the sound, instead of cutting out, when the system stalls.
- **Windows:** the audio helper no longer pauses everybody's sound while another application's stream is opened, holds back 50 ms instead of 100, keeps its rhythm while a game uses every processor core, and turns a mix that is too loud down instead of clipping it.
- **The studio rests in the background.** Its decorations stand still when another window is in front, and minimised it draws nothing at all.
- A new **Ultra** preset (1440p / 60 FPS / 20 Mbps) for wired local networks.

`node scripts/bench-latency.js` measures all of this on your own computer.

## Since 3.0

- **A completely redesigned broadcast studio and viewer.** A live HUD replaces the old panels: on-air title and status line, a SOURCE → CAPTURE → AUDIO → ON AIR progress rail, split-flap viewer counter, measured upload bitrate chart against your bitrate cap, a rolling audio waveform, and a ticker tape of real session telemetry. Fonts ship with the app and relay; nothing loads from a third-party CDN.
- **A rebuilt player.** Video starts automatically; browsers that block sound get muted playback with a clear **Tap to unmute** instead of a blank frame. Controls auto-hide while watching, and so does the cursor. Double-click toggles fullscreen. Adds fit/fill, a stats panel (resolution, frame rate, bitrate, codec, estimated latency, jitter, packet loss, dropped frames), an incoming-audio meter, volume memory, a shortcut sheet, screen wake lock, media-key support and automatic recovery when a LAN connection fails.
- An optional **screen filter** (halftone, film grain, scanlines and a slow scan sweep) for the full look. It is **off by default**; turn it on or off with **Filter** in the studio header, or the filter button / **V** in the viewer. Each browser remembers its own choice.
- Respects *reduce motion* system settings.

## What it does

- Captures a selected screen or window through Electron/Chromium
- Window shares capture the owning application's audio, not the entire system mix
- Screen shares exclude the Discord desktop application and its helper processes using native OS audio capture
- Refuses accidental silent capture when system audio is requested; offers an explicit video-only mode
- Streams peer-to-peer on LAN, or uploads one WebRTC feed to your own LiveKit forwarding server for Internet viewers
- Uses Opus stereo at 48 kHz with in-band forward-error correction and WebRTC A/V timestamps
- Offers 720p, 1080p, 1440p, or native resolution at 30/60 FPS
- Supports multiple browser viewers, live bitrate/resolution stats, fullscreen, and Picture-in-Picture
- Protects each run with a random 192-bit pairing token kept in the URL fragment (not HTTP logs)
- Uses no trackers, accounts, telemetry, or third-party cloud service; LAN uses no ICE servers, Internet mode uses your server's ICE/TURN transport
- Adds balanced/motion/detail/economy presets, source refresh, stream mute, elapsed time, and keyboard playback controls
- Includes native Mac menus, a custom app icon, protected desktop IPC, and sleep prevention while sharing

## Requirements

- macOS 14.2 or newer; Windows 11, or updated Windows 10 version 2004 / build 19041 or newer. Filtered audio still requires successful native API activation; see Windows compatibility below
- Node.js 20 or newer and native compiler tools for source installation (Xcode Command Line Tools on Mac; Visual Studio C++ Build Tools + Windows SDK on Windows). The packaged Windows and macOS builds are self-contained and need none of these
- LAN: host and viewers on the same LAN/VLAN with client-to-client traffic allowed
- Internet: your own Linux VPS, DNS hostname, Docker + Compose, and open media ports (see [server guide](server/README.md))
- A current Chromium, Edge, Firefox, or Safari browser; PiP depends on that browser's support

## Install

Download the portable applications from the [4.0.0 release](https://github.com/christianKossmann2741/chdss/releases/tag/v4.0.0). No source checkout or Node/npm is needed to run either desktop download. `SHA256SUMS` accompanies each release. Native audio isolation is covered by policy and synthetic PCM tests; physical acceptance on every OS build (notably Windows 10) is still recommended before relying on it. See the [macOS](native/macos/README.md) and [Windows](native/windows/README.md) notes.

### macOS

Download `CHDSS-*-macOS-arm64.zip`, extract `CHDSS.app`, and launch it (moving it to Applications is optional). This is an **Apple Silicon** application, not an Intel/universal build. It is ad-hoc signed but **not Developer ID signed or notarized**. macOS may require Privacy & Security → Open Anyway; only approve an app whose source and checksum you trust. Replacing an ad-hoc-signed build can require recording permission to be granted again.

The source installer remains available for development:

```bash
./install.sh
chdss
```

The default locations are `~/.local/share/chdss` and `~/.local/bin/chdss`. Override them with `CHDSS_HOME` and `CHDSS_BIN_DIR`. If `~/.local/bin` is not on PATH, the installer prints the exact line to add.

Allow **CHDSS** in System Settings → Privacy & Security → **Screen & System Audio Recording**, then fully quit and reopen it. A bundled native helper uses ScreenCaptureKit application filters for audio, separately from Electron's video capture. The app and helper include permission usage descriptions. Source launches can use Electron/the terminal's permission identity instead of CHDSS. If macOS denies either capture path, CHDSS fails visibly rather than reverting to unfiltered audio.

### Windows 10 / 11 (PowerShell)

For the portable edition, download `CHDSS-*-Windows-Portable.exe` from the latest GitHub release and run it directly. It includes Electron and Node.js, requires no npm, Git, administrator access, PATH changes, or uninstaller, and can be moved or deleted as a single file. Electron may still create ordinary temporary files and Chromium cache data while running. Windows SmartScreen may warn because the executable is not code-signed; use **More info → Run anyway** only if it came from this repository.

The source installer remains available for development:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install.ps1
chdss
```

The installer uses `%LOCALAPPDATA%\CHDSS`, creates `%LOCALAPPDATA%\CHDSS-command\chdss.cmd`, and adds only that command directory to the user PATH. Open a new terminal after installation. If Windows Firewall prompts, allow **Private networks** only.

**Windows 10 audio compatibility:** the previous helper rejected builds below 20348 before trying capture. Microsoft documents that threshold, but [OBS's maintained implementation](https://github.com/obsproject/obs-studio/blob/master/plugins/win-wasapi/plugin-main.cpp) enables the same process-filter API from updated Windows 10 version 2004 (build 19041). CHDSS now allows those builds to try native activation too. This includes Windows 10 22H2 / build 19045, but is not a guarantee for every patch level or audio driver. Install available Windows updates first and check the build with `winver`. Older builds or failed activation stop with an explicit error; unfiltered system audio is never substituted. Windows 10 itself reached normal end of support in October 2025; this compatibility change does not restore OS security support.

## Use

1. Open the portable app on the computer whose screen will be shared.
2. Start with the **Balanced** preset on the spec card (1080p / 30 FPS / 5 Mbps). Use **Economy (720p / 30 FPS / 2.5 Mbps)** for less stable connections, **Motion** for 60 FPS, **Detail** for text, or **Ultra (1440p / 60 FPS / 20 Mbps)** on a fast local network with a computer that encodes video in hardware. Bitrate is a cap, not a measured speed. A new viewer starts at that bitrate and full resolution instead of a blurry picture that sharpens over the first seconds; if their connection cannot carry it, the stream adapts down within about a second.
3. Select the screen or window in CHDSS.
4. Click **Start broadcast**. The progress rail lights up as capture and audio come online.
5. Play a sound in the shared application and confirm the audio waveform moves. If native filtering cannot start, CHDSS refuses to silently downgrade or capture the full system mix. Uncheck **Include filtered audio** only when you intentionally want video only. A live track alone is not proof that audible samples are reaching viewers.
6. Choose **Network adapter / IP address** beside the viewer link, then **Copy**. Ethernet, Wi-Fi and virtual adapters such as ZeroTier are listed by their real IP and adapter name. Send the link only to people on that network. Anyone holding the current link can watch until CHDSS exits.
7. On the viewer, click **Tap to unmute** if the browser's autoplay policy started the feed muted. Press **I** for live stream statistics and **?** for all shortcuts.

The pairing code changes every time the app starts. Closing CHDSS stops the HTTP/signaling server and every media peer.

The selected adapter/address is remembered, but the invitation token is not saved. **Refresh** re-enumerates adapters after connecting/disconnecting ZeroTier or another VPN; a removed address falls back to an available one. IPv4 aliases and browser-usable IPv6 addresses are supported. Scoped IPv6 link-local addresses are omitted because they do not form portable browser links. Choosing an IP changes the invitation URL, not the WebRTC ICE routing policy. Both devices must be joined/authorized on the same ZeroTier network, and host firewalls must allow the selected interface. End-to-end connectivity over your particular VPN still needs testing.

### Optional Internet sharing

Download and extract `CHDSS-*-Debian-Server.tar.gz` on your VPS, then run:

```bash
bash server/chdss-server.sh start --domain stream.example.com
bash server/chdss-server.sh publisher-key
```

DNS must point to the VPS first. Docker Engine + Compose are prerequisites; Node/npm run inside containers. The launcher does not install host packages, modify firewalls, or replace existing web servers. See the [complete server setup, required ports, security model, and reverse-proxy integration](server/README.md).

In CHDSS, choose **Share access → Internet**, enter your HTTPS server origin and private publisher key, then create a session. Internet viewers receive the resolution, frame rate and bitrate you chose. While a session is open and you are on air, CHDSS uploads to your server continuously, also when nobody is watching yet, so the first viewer sees full quality at once; end the Internet session when you do not need it. Share the **viewer link and generated session password**, never the publishing key. LAN remains available independently. **Stop sharing** pauses media; **End Internet session** revokes access. Sessions expire after 12 hours and support up to 12 remote viewers. Restarting/replacing a session generates a new password. If the server cannot confirm revocation, the app warns you rather than claiming success.

### Keyboard controls

- Desktop: **Cmd/Ctrl+Shift+S** starts/stops sharing; **Cmd/Ctrl+R** refreshes sources.
- Viewer: **Space**/**K** play/pause, **M** mute, **↑/↓** volume, **F** fullscreen (or double-click), **P** Picture in Picture, **Z** fit/fill, **V** screen filter, **I** stats, **?** shortcut sheet, **Esc** closes panels. Shortcuts do not fire while typing a password. Volume, fit mode and the stats panel are remembered per browser; invitation codes and passwords never are.

## Audio reliability

CHDSS captures stereo 48 kHz audio through native application filters, feeds it into a bounded AudioWorklet queue, and publishes the resulting media track alongside video. The delay of that queue follows how evenly the operating system delivers audio: 10 to 30 ms when it arrives like clockwork, and as much as recent stalls called for (never more than 300 ms) when it does not; macOS regularly holds audio back for 50 to 200 ms and then hands it over at once. The queue changes its delay by repeating or leaving out a few milliseconds where the waveform matches itself, which is not heard as a gap or a click. It does not capture a microphone or apply microphone-oriented echo cancellation/noise suppression/automatic gain. Opus stereo uses forward-error correction and high network priority. The UI shows the chosen audio scope and a live level meter. Native audio and Electron video are separately captured, so the shared WebRTC connection does not by itself guarantee perfect A/V alignment.

No application can guarantee perfect audio over arbitrary Wi-Fi, drivers, browser versions, or hardware. CHDSS instead fails visibly when no audio track exists and exposes enough diagnostics to catch the common failure before sharing the link. For lowest delay and cleanest audio, use Ethernet or 5/6 GHz Wi-Fi and avoid saturating the LAN.

### Audio scope and limitations

- **Window:** macOS captures the owning application; Windows captures its process tree. Operating systems do not expose a general audio stream for each individual window. Other windows or tabs sharing that application's audio process can also be audible. This is application isolation, not a claim of per-tab isolation.
- **Screen:** native Discord desktop variants and their helper processes are excluded. Windows mixes separately allowed application process-loopback streams, rather than trying to subtract Discord from a pre-mixed endpoint stream. macOS uses application-filtered ScreenCaptureKit capture.
- **Discord in a browser:** the OS sees browser audio, not an identifiable Discord audio process. Use the Discord desktop app during sharing. Browser-hosted voice calls inside a captured browser cannot be selectively removed.
- **Capture interruption:** if the operating system's capture service hiccups, CHDSS restores filtered audio by itself with the same filter. Viewers hear a moment of silence, the audio panel shows *reconnecting…*, and the broadcast carries on. Applications that start or quit while you share no longer interrupt audio.
- **Capture failure:** if filtered audio cannot be restored, or cannot start, sharing stops with the reason on screen. There is no automatic fallback to full-system loopback. Explicit video-only mode remains available.
- The helper tracks application/process changes during sharing. The shared window or application disappearing ends the share; it is never permission to broaden audio capture.
- Selecting Discord itself as a window intentionally selects that application's audio. Avoid it if your purpose is excluding the call.

Native implementation and acceptance tests: [macOS](native/macos/README.md), [Windows](native/windows/README.md). Packaged startup, policy tests, and synthetic PCM transport tests are distinct from physical audio-isolation verification.

### When sharing stops unexpectedly

The studio says why (the window closed, the system ended the capture, filtered audio failed), and **Help → Show Diagnostics Log** opens a local `chdss.log` with timestamped share starts and stops, audio recoveries and failures. The log stays on your computer, is capped at about 2 MB, and never contains invitation links, passwords, keys or window titles. Attach it when reporting a problem.

### Diagnostics build for Windows

When a problem cannot be explained from that short log (sound that stops in the middle of a share, for example), use `CHDSS-*-Windows-Portable-Diagnostics.exe` from the release instead of the regular executable. It is the same application, and it writes down everything it does:

- **One log file per launch**, named `CHDSS-session-<date>_<time>.log`, in a `CHDSS-Logs` folder next to the `.exe`. If that folder cannot be written, the log goes to `%APPDATA%\CHDSS\logs\sessions`. **Help → Show Diagnostics Log** shows the file of the running session, and the window title and the studio's top bar say that this build is logging.
- **What it records:** the computer (Windows version, processor, memory, displays, graphics adapter), every step of starting and stopping a share, each viewer connecting and leaving, and what the audio helper decides: which applications are playing, which are captured and why one is not, every capture stream that opens, breaks or closes, output device changes, and the start and end of every silence longer than three seconds.
- **Every five seconds on air** it notes where picture and sound are along their way: the level leaving the audio helper, what reaches the studio window, the playback queue, what is sent to each viewer (resolution, frame rate, bitrate, what limits quality, loss), and what each local-network viewer's browser reports receiving, including whether it is muted there. A stage that shows silence or nothing is where the sound stopped.
- **What it leaves out:** invitation links and codes, passwords, publisher keys and window titles. It does contain the names of running programs that play audio, the names of your audio devices, the folder CHDSS runs from, your local network addresses and the browser version of viewers. Nothing is uploaded: the files stay where they are until you send or delete them.
- A session stops logging at 32 MB, and the 50 most recent session files are kept.

To reproduce a problem: start the diagnostics executable, share until it happens, note the time, quit CHDSS, and send the newest file from `CHDSS-Logs`. The regular build can write the same log when started with the environment variable `CHDSS_DIAGNOSTICS=1` (also on macOS, where the audio helper does not add its own lines).

## Network and security model

CHDSS listens on all local interfaces on TCP port `41730` by default. Set another port before launch:

```bash
CHDSS_PORT=41800 chdss
```

PowerShell:

```powershell
$env:CHDSS_PORT=41800; chdss
```

**LAN mode** uses direct WebRTC host candidates only. Its viewer invitation cannot authenticate as the broadcaster: publishing uses a distinct secret restricted to loopback. Signaling is size/rate-limited with authentication deadlines. LAN viewer links use HTTP; therefore use them only on a trusted private network. The token prevents casual discovery, not active interception by a hostile network administrator. Never forward the desktop's port to the Internet.

**Internet mode** uses HTTPS/WSS and DTLS-SRTP to a trusted, self-hosted SFU. Passwords are generated with cryptographic randomness, viewers receive subscribe-only short-lived admission tokens, and the signaling proxy checks active-session membership. **The VPS is trusted with the media; this is not end-to-end encryption against its operator.** No recording service is included. UDP and TCP/7881 fallback are supported, plus authenticated TURN/UDP; restrictive networks that require TURN/TLS over port 443 may still block media. Server bandwidth/cost scales with viewers.

## Uninstall

macOS:

```bash
~/.local/share/chdss/uninstall.sh
```

Windows PowerShell:

```powershell
& "$env:LOCALAPPDATA\CHDSS\uninstall.ps1"
```

## Development

```bash
npm ci
npm ci --prefix server
npm test
npm run check
node scripts/build-native.js
npm start
npm run dist:win
npm run dist:mac
npm run dist:server
npm run preview
```

`node scripts/bench-latency.js` runs the real studio and viewer pages with a synthetic, time-stamped screen and sound and prints how old both are when the viewer receives them, what encodes the video, and the processor time used. `--compare <folder>` runs another checkout alternately, for a fair before-and-after comparison.

`npm run preview` serves the studio with a mocked desktop bridge (synthetic screen and tone) next to a real LAN viewer at `http://127.0.0.1:41792/host.html` and `http://127.0.0.1:41792/#preview-viewer`, for iterating on the interface in any browser.

Interface fonts (IBM Plex Mono, Inter Tight, Instrument Serif; SIL Open Font License) are copied from npm into `public/vendor/fonts` by `npm run build:web`, with their licenses.


The test suite covers pairing-role isolation, malformed inputs, relay password revocation, least-privilege tokens, rate limits, native-helper lifecycle and relaunch, bounded PCM buffering, network-adapter inventory, UI controls, and packaging. `node scripts/smoke-filtered.js` verifies synthetic PCM through the real AudioWorklet and decoded LAN audio, including start-bitrate and stereo negotiation, self-healing audio status, mute, stop/re-share, denial, and fatal-filter cleanup. On Windows, `native/bin/win32-x64/loop-tests.exe` runs the audio helper's real capture loop against simulated audio devices. `npx playwright install chromium && npm run smoke` adds a real Docker LiveKit SFU. Synthetic transport verification does **not** establish native OS audio isolation or public-VPS firewall reachability. `node scripts/verify-mac.js` launches the built Mac bundle and tests native screen capture when permissions permit. CI compiles the native helpers and runs native policy/PCM tests before release packaging.

## License

MIT
