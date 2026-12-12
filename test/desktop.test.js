import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = name => readFile(new URL(`../${name}`, import.meta.url), 'utf8');

test('desktop exposes native menus, sandbox and guarded IPC', async () => {
  const main = await read('src/main.js');
  assert.match(main, /Menu\.setApplicationMenu/);
  assert.match(main, /sandbox: true/);
  assert.match(main, /senderFrame/);
  assert.match(main, /setWindowOpenHandler/);
  assert.match(main, /powerSaveBlocker/);
  assert.match(main, /dialog\.showMessageBox/);
  assert.match(main, /titleBarStyle:.*hiddenInset/);
});

test('audio recovery and diagnostics are wired from the helper to the studio', async () => {
  const [main, preload, host] = await Promise.all([read('src/main.js'), read('src/preload.cjs'), read('public/host.js')]);
  assert.match(main, /nativeAudio\.on\('status'[^\n]*chdss:audio-status/);
  assert.match(preload, /onAudioStatus:[\s\S]*chdss:audio-status/);
  assert.match(host, /onStatus:/);
  assert.match(host, /reconnecting…/);
  // Every way a share can end leaves a reason in the local log and, when unexpected, on screen.
  assert.match(main, /handle\('chdss:log'/);
  assert.match(preload, /log: message => ipcRenderer\.invoke\('chdss:log'/);
  assert.match(host, /videoTrack\.onended = \(\) => \{ void stopShare\('the screen or window capture ended'\); setError\(/);
  assert.match(main, /Show Diagnostics Log/);
});
