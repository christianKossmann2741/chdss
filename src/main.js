import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, MessageChannelMain, powerMonitor, powerSaveBlocker, screen, session, shell, systemPreferences } from 'electron';
import { desktopCapturer } from 'electron';
import { randomBytes } from 'node:crypto';
import { cpus, freemem, networkInterfaces, release, totalmem, version as osVersion } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createShareServer } from './server.js';
import { normalizePort } from './config.js';
import { viewerAddresses } from './network-addresses.js';
import { RelaySession } from './relay-client.js';
import { NativeAudioCapture, audioHelperPath } from './native-audio.js';
import { AudioChannel } from './audio-channel.js';
import { createLog, createSessionLog } from './log.js';
import { fieldTrials } from './webrtc-trials.js';
import { prioritize } from './priority.js';
import { createFlowMeter, diagnosticsEnabled, maskAddress, sessionLogDirectories, shortId } from './diagnostics.js';

// A local diagnostics file only: nothing is uploaded. It answers "why did sharing stop?" after the fact.
// The diagnostics build instead keeps one detailed file per launch (see diagnostics.js); `trace` lines
// exist only there.
const diagnostics = diagnosticsEnabled();
const sessionLog = diagnostics ? createSessionLog(() => sessionLogDirectories({ appLogs: app.getPath('logs') })) : null;
const log = sessionLog ? sessionLog.log : createLog(() => app.getPath('logs'));
const trace = sessionLog ? sessionLog.log : () => {};
// Read by Chromium when it starts, so these must be set before the application is ready.
app.commandLine.appendSwitch('force-fieldtrials', fieldTrials());
// The studio encodes for every viewer. It must not lose priority because a game covers its window.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
let share;
let mainWindow;
let selectedSourceId;
let captureSourceId;
let sharing = false;
let sleepBlocker;
let quitting = false;
let closing = false;
const remoteSession = new RelaySession();
// Only the Windows helper reports its own steps; the macOS helper takes no such argument.
const nativeAudio = new NativeAudioCapture({ helperPath: audioHelperPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath }), helperArguments: diagnostics && process.platform === 'win32' ? ['--diagnostics'] : [] });
let audioCaptureId;
let audioChannel;
const audioFlow = createFlowMeter();
let audioFlowTimer;
const sendStudio = (channel, packet) => {
  if (mainWindow && !mainWindow.webContents.isDestroyed() && trustedFrame(mainWindow.webContents.mainFrame)) mainWindow.webContents.send(channel, packet);
};
nativeAudio.on('data', packet => {
  if (packet.captureId !== audioCaptureId) return;
  if (diagnostics) audioFlow.packet(packet.samples);
  if (!audioChannel?.send(packet.samples) && diagnostics) audioFlow.held();
});
nativeAudio.on('failure', packet => { log(`audio failed: ${packet.message}${packet.code ? ` [${packet.code}]` : ''}`); sendStudio('chdss:audio-failure', packet); });
nativeAudio.on('status', packet => { log(`audio ${packet.state}${packet.message ? `: ${packet.message}` : ''}`); sendStudio('chdss:audio-status', packet); });
/** Opens the port that takes this capture's audio directly to the studio's audio thread. */
function openAudioChannel(captureId) {
  closeAudioChannel();
  const { port1, port2 } = new MessageChannelMain();
  audioCaptureId = captureId;
  audioChannel = new AudioChannel(port1);
  mainWindow.webContents.postMessage('chdss:audio-port', { captureId }, [port2]);
}
function closeAudioChannel() {
  audioCaptureId = undefined;
  audioChannel?.close();
  audioChannel = undefined;
}
nativeAudio.on('trace', packet => trace(`audio ${packet.message}`));
/** Diagnostics build: every five seconds of a capture, what the helper delivered. */
function watchAudioFlow(active) {
  clearInterval(audioFlowTimer);
  audioFlowTimer = undefined;
  if (!diagnostics || !active) return;
  audioFlow.summary();
  audioFlowTimer = setInterval(() => trace(audioFlow.summary()), 5000);
}

function trustedFrame(frame) {
  try { const url = new URL(frame?.url); return url.origin === share.localUrl && url.pathname === '/host.html'; }
  catch { return false; }
}

// Requests whose arguments are safe to write down (a source identifier, a boolean). Never the ones
// that carry a key, a password or an invitation.
const describedRequests = new Set(['chdss:select-source', 'chdss:audio-start', 'chdss:sharing']);
function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || !trustedFrame(event.senderFrame)) { trace(`request ${channel} refused: untrusted caller`); throw new Error('Untrusted IPC caller'); }
    if (!diagnostics || channel === 'chdss:log') return callback(...args);
    const started = Date.now();
    const label = `request ${channel}${describedRequests.has(channel) ? ` (${String(args[0]).slice(0, 80)})` : ''}`;
    try {
      const result = await callback(...args);
      trace(`${label} done in ${Date.now() - started} ms`);
      return result;
    } catch (error) { trace(`${label} failed after ${Date.now() - started} ms: ${error.message}`); throw error; }
  });
}

/** Diagnostics build: the machine and runtime this session ran on. */
function describeSystem() {
  const gigabytes = bytes => (bytes / 1024 ** 3).toFixed(1);
  const offset = -new Date().getTimezoneOffset();
  const processors = cpus();
  trace(`system: ${process.platform} ${release()} (${osVersion()}) ${process.arch} · ${processors[0]?.model?.trim() ?? 'unknown CPU'} × ${processors.length} · memory ${gigabytes(totalmem())} GB, ${gigabytes(freemem())} GB free · locale ${app.getLocale()} · UTC${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`);
  trace(`runtime: Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node} · ${app.isPackaged ? 'packaged' : 'development'} · helper ${nativeAudio.helperPath}`);
  trace(`log file: ${sessionLog.path ?? 'could not be created'}`);
  const describeDisplays = () => screen.getAllDisplays().map(display => `${display.size.width}x${display.size.height} @${display.scaleFactor}x ${Math.round(display.displayFrequency)} Hz${display.id === screen.getPrimaryDisplay().id ? ' primary' : ''}`).join(', ');
  trace(`displays: ${describeDisplays()}`);
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, () => trace(`displays changed (${event}): ${describeDisplays()}`));
  try { trace(`graphics features: ${Object.entries(app.getGPUFeatureStatus()).map(([feature, status]) => `${feature} ${status}`).join(', ')}`); } catch { /* Optional. */ }
  app.getGPUInfo('basic').then(info => trace(`graphics adapters: ${(info?.gpuDevice ?? []).map(device => `vendor 0x${Number(device.vendorId).toString(16)} device 0x${Number(device.deviceId).toString(16)}${device.driverVersion ? ` driver ${device.driverVersion}` : ''}${device.active ? ' (active)' : ''}`).join(', ') || 'unknown'}`)).catch(() => {});
  process.on('uncaughtExceptionMonitor', error => trace(`main process exception: ${error?.stack ?? error}`));
  process.on('unhandledRejection', error => trace(`main process unhandled rejection: ${error?.stack ?? error}`));
}

function setSharing(active) {
  sharing = active === true;
  if (sharing && sleepBlocker === undefined) sleepBlocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!sharing && sleepBlocker !== undefined) { powerSaveBlocker.stop(sleepBlocker); sleepBlocker = undefined; }
  const raised = prioritize(app.getAppMetrics(), sharing);
  if (raised) trace(`${raised} processes set to ${sharing ? 'above normal' : 'normal'} priority`);
}

async function requestQuit() {
  if (closing || quitting) return;
  closing = true;
  try {
    if (sharing || remoteSession.active) {
      const result = await dialog.showMessageBox(mainWindow, { type: 'question', message: 'End sharing and quit CHDSS?', detail: 'Your LAN stream and Internet session will be stopped.', buttons: ['Keep sharing', 'End and quit'], defaultId: 0, cancelId: 0 });
      if (result.response !== 1) return;
    }
    try { await remoteSession.end(); } catch {
      const result = await dialog.showMessageBox(mainWindow, { type: 'warning', message: 'The server could not confirm session closure.', detail: 'Quitting stops your upload, but the password may remain valid until the server session expires. Retry, or quit and stop the session on the server.', buttons: ['Go back', 'Quit anyway'], defaultId: 0, cancelId: 0 });
      if (result.response !== 1) return;
    }
    quitting = true;
    log('quitting');
    setSharing(false);
    watchAudioFlow(false);
    await nativeAudio.stop();
    await share?.close();
    app.quit();
  } finally { closing = false; }
}

async function configureCapture() {
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const sourceId = selectedSourceId;
    selectedSourceId = undefined;
    if (request.frame !== mainWindow?.webContents.mainFrame || !trustedFrame(request.frame) || !sourceId) { trace('screen capture request refused: no source was selected by the studio'); callback({}); return; }
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
      const source = sources.find(item => item.id === sourceId);
      // Video only. Native helpers enforce the audio scope separately.
      if (source && !request.audioRequested) captureSourceId = source.id;
      trace(`screen capture request for ${sourceId}: ${source && !request.audioRequested ? 'granted' : source ? 'refused (audio was requested)' : 'refused (the source is gone)'}`);
      callback(source && !request.audioRequested ? { video: source } : {});
    } catch (error) { trace(`screen capture request for ${sourceId} failed: ${error.message}`); callback({}); }
  }, { useSystemPicker: false });
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(contents === mainWindow?.webContents && trustedFrame(contents.mainFrame) && ['media', 'display-capture'].includes(permission));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission) => contents === mainWindow?.webContents && trustedFrame(contents.mainFrame) && ['media', 'display-capture'].includes(permission));
}

async function createWindow() {
  const token = randomBytes(24).toString('base64url');
  const hostToken = randomBytes(32).toString('base64url');
  const port = normalizePort(process.env.CHDSS_PORT);
  log(`CHDSS ${app.getVersion()}${diagnostics ? ' diagnostics build' : ''} started on ${process.platform} ${release()} (${process.arch})`);
  if (diagnostics) describeSystem();
  share = await createShareServer({
    port, token, hostToken, reports: diagnostics,
    observe: (event, details) => trace(`server: ${event}${details.viewerId ? ` ${shortId(details.viewerId)}` : ''}${details.address ? ` from ${maskAddress(details.address)}` : ''}${details.reason ? ` (${details.reason})` : ''}${details.viewers === undefined ? '' : ` · ${details.viewers} viewer${details.viewers === 1 ? '' : 's'} connected`}`)
  });
  trace(`viewer server listening on port ${share.port}`);
  // Computers that sleep, lock or lose their graphics process explain many "it just stopped" reports.
  for (const event of ['suspend', 'resume', 'lock-screen', 'unlock-screen', 'shutdown']) powerMonitor.on(event, () => log(`system: ${event}`));
  app.on('child-process-gone', (_event, details) => log(`child process gone: ${details?.type ?? 'unknown'}${details?.name ? ` (${details.name})` : ''}, ${details?.reason ?? 'unknown'}, exit code ${details?.exitCode ?? '?'}`));
  await configureCapture();
  handle('chdss:details', () => {
    const networkAddresses = viewerAddresses(networkInterfaces(), share.port, token);
    trace(`network adapters: ${networkAddresses.map(entry => `${entry.adapter} ${maskAddress(entry.address)}`).join(', ') || 'none'}`);
    return {
      hostToken,
      version: app.getVersion(),
      networkAddresses,
      viewerUrls: networkAddresses.map(entry => entry.url),
      platform: process.platform,
      // Set in the diagnostics build only: where this session is being logged.
      diagnostics: sessionLog ? sessionLog.path ?? 'unavailable' : null,
      screenPermission: process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted'
    };
  });
  handle('chdss:copy', text => clipboard.writeText(String(text).slice(0, 8192)));
  const openPermissions = () => shell.openExternal(process.platform === 'darwin' ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture' : 'ms-settings:privacy-graphicscaptureprogrammatic');
  handle('chdss:permissions', openPermissions);
  handle('chdss:sharing', setSharing);
  handle('chdss:audio-start', async sourceId => {
    if (sourceId !== captureSourceId) throw new Error('Audio source does not match the captured video.');
    try {
      const ready = await nativeAudio.start(sourceId);
      openAudioChannel(ready.captureId);
      log(`audio ready: ${ready.scope}`);
      watchAudioFlow(true);
      return ready;
    } catch (error) { log(`audio could not start: ${error.message}`); throw error; }
  });
  handle('chdss:log', message => log(`studio: ${String(message)}`));
  handle('chdss:audio-stop', async () => { captureSourceId = undefined; closeAudioChannel(); watchAudioFlow(false); await nativeAudio.stop(); });
  handle('chdss:relay-create', async (url, key) => {
    let host = 'an invalid address';
    try { host = new URL(url).host; } catch { /* Validated again by the session itself. */ }
    try { const created = await remoteSession.create(url, key); log(`Internet session created on ${host}`); return created; }
    catch (error) { log(`Internet session on ${host} could not be created: ${error.message}`); throw error; }
  });
  handle('chdss:relay-end', async () => {
    try { const ended = await remoteSession.end(); log('Internet session ended'); return ended; }
    catch (error) { log(`Internet session could not be ended: ${error.message}`); throw error; }
  });
  handle('chdss:sources', async () => {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
    // Counted, never named: window titles stay out of the log.
    trace(`sources listed: ${sources.filter(source => source.id.startsWith('screen:')).length} screens, ${sources.filter(source => source.id.startsWith('window:')).length} windows`);
    return sources.map(source => ({ id: source.id, name: source.name }));
  });
  handle('chdss:select-source', async sourceId => {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find(item => item.id === sourceId);
    if (!source) throw new Error('The selected screen or window is no longer available.');
    selectedSourceId = source.id;
    captureSourceId = undefined;
  });

  mainWindow = new BrowserWindow({
    width: 1160,
    height: 850,
    minWidth: 820,
    minHeight: 620,
    backgroundColor: '#090b0c',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 20, y: 22 },
    show: false,
    title: diagnostics ? 'CHDSS · diagnostics build · this session is being logged' : "Christian's Handy Dandy Screen Share",
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.on('will-frame-navigate', event => event.preventDefault());
  mainWindow.webContents.on('will-redirect', event => event.preventDefault());
  mainWindow.webContents.on('render-process-gone', (_event, details) => { log(`studio window process gone: ${details?.reason ?? 'unknown'}${details?.exitCode === undefined ? '' : ` (exit code ${details.exitCode})`}`); setSharing(false); watchAudioFlow(false); closeAudioChannel(); void nativeAudio.stop(); remoteSession.end().catch(() => {}); });
  mainWindow.webContents.on('did-start-navigation', () => { captureSourceId = undefined; watchAudioFlow(false); closeAudioChannel(); void nativeAudio.stop(); });
  mainWindow.on('unresponsive', () => log('studio window stopped responding'));
  mainWindow.on('responsive', () => log('studio window is responding again'));
  if (diagnostics) {
    // The window keeps saying which build this is; the page title would replace it.
    mainWindow.on('page-title-updated', event => event.preventDefault());
    mainWindow.webContents.on('did-finish-load', () => trace('studio window loaded'));
    mainWindow.webContents.on('did-fail-load', (_event, code, description) => trace(`studio window failed to load: ${description} (${code})`));
    for (const event of ['minimize', 'restore', 'hide', 'show']) mainWindow.on(event, () => trace(`studio window: ${event}`));
    // Warnings and errors the studio page prints. Electron has passed these both as an object and as arguments.
    mainWindow.webContents.on('console-message', (event, level, message, line, source) => {
      const entry = typeof event?.message === 'string' ? event : { level, message, lineNumber: line, sourceId: source };
      const severity = typeof entry.level === 'number' ? ['debug', 'info', 'warning', 'error'][entry.level] ?? 'info' : String(entry.level);
      if (severity !== 'warning' && severity !== 'error') return;
      let file = '';
      try { file = new URL(entry.sourceId).pathname; } catch { /* No source location. */ }
      trace(`studio console ${severity}: ${String(entry.message).slice(0, 1500)}${file ? ` (${file}:${entry.lineNumber})` : ''}`);
    });
  }
  mainWindow.on('close', event => { if (!quitting) { event.preventDefault(); void requestQuit(); } });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  const command = name => { if (!mainWindow.isDestroyed()) mainWindow.webContents.send('chdss:command', name); };
  // The page cannot tell by itself: it is kept from being throttled in the background.
  const windowState = () => { if (!mainWindow.isDestroyed()) command(`window-${mainWindow.isMinimized() || !mainWindow.isVisible() ? 'hidden' : mainWindow.isFocused() ? 'active' : 'inactive'}`); };
  for (const event of ['minimize', 'restore', 'hide', 'show', 'focus', 'blur']) mainWindow.on(event, windowState);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'Stream', submenu: [
      { label: 'Start / Stop Sharing', accelerator: 'CommandOrControl+Shift+S', click: () => command('toggle-sharing') },
      { label: 'Refresh Sources', accelerator: 'CommandOrControl+R', click: () => command('refresh-sources') },
      { label: 'Screen Recording Permissions…', click: openPermissions },
      { type: 'separator' }, { role: 'quit' }
    ] },
    { role: 'editMenu' }, { role: 'windowMenu' },
    { label: 'Help', submenu: [{ label: 'Show Diagnostics Log', click: () => { if (sessionLog?.path) shell.showItemInFolder(sessionLog.path); else void shell.openPath(app.getPath('logs')); } }, { label: 'About CHDSS', click: () => dialog.showMessageBox(mainWindow, { message: `CHDSS ${app.getVersion()}`, detail: 'Christian’s Handy Dandy Screen Share\nLAN by default. Your server when you need it.\nWindow audio is scoped to its application. Screen audio excludes the Discord desktop app. Browser-hosted Discord is not separately identifiable.' }) }] }
  ]));
  await mainWindow.loadURL(`${share.localUrl}/host.html`);
}

const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(createWindow).catch(error => { dialog.showErrorBox('CHDSS could not start', error.code === 'EADDRINUSE' ? 'Port 41730 is in use. Quit the other CHDSS instance, or set CHDSS_PORT to another port.' : error.message); quitting = true; app.quit(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => { if (!quitting) { event.preventDefault(); void requestQuit(); } });
}
