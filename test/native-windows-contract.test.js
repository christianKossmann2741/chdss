import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
// Git checks files out with CRLF on Windows.
const read = name => fs.readFileSync(path.join(root, 'native/windows', name), 'utf8').replaceAll('\r\n', '\n');
test('native process capture uses include-tree activation with float48 stereo and lifecycle contract', () => {
  assert.ok(fs.existsSync(path.join(root, 'native/windows/main.cpp')), 'real Windows helper implementation missing');
  const code = read('main.cpp');
  assert.match(code, /ActivateAudioInterfaceAsync/);
  assert.match(code, /PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE/);
  assert.doesNotMatch(code, /PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE/);
  assert.match(code, /WAVE_FORMAT_IEEE_FLOAT/);
  assert.match(code, /48000/);
  assert.match(code, /AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM/);
  assert.match(code, /GetWindowThreadProcessId/);
  assert.match(code, /IAudioSessionManager2/);
  assert.match(code, /SetConsoleCtrlHandler/);
  assert.match(code, /CancelSynchronousIo/);
  assert.match(code, /\{\\"type\\":\\"ready\\"/);
  assert.match(code, /\{\\"type\\":\\"error\\"/);
  assert.match(code, /20348/);
});
test('nothing slow happens on the thread that delivers audio', () => {
  const code = read('main.cpp');
  const loop = code.slice(code.indexOf('while (!stopping()) {\n    auto pass'), code.indexOf('capture ended: '));
  assert.ok(loop.length > 1000, 'the capture loop was found');
  // Opening a stream and asking devices for their sessions take tens to hundreds of milliseconds.
  assert.doesNotMatch(loop, /make_unique<Capture>|active_sessions\(/);
  assert.match(loop, /make_unique<Opening>/);
  assert.match(loop, /scanner->take/);
  // Windows only: a precise timer, the multimedia scheduler, and no power throttling.
  assert.match(code, /CREATE_WAITABLE_TIMER_HIGH_RESOLUTION/);
  assert.match(code, /AvSetMmThreadCharacteristicsW/);
  assert.match(code, /refuse_power_throttling\(\);/);
  for (const name of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) assert.match(fs.readFileSync(path.join(root, name), 'utf8'), /loop-tests\.exe/);
});
test('cleanup cannot hide runtime errors as a requested shutdown', () => {
  const code = read('main.cpp');
  assert.match(code, /shutdown_requested/);
  assert.doesNotMatch(code, /bool requested = stopping\(\)/);
  assert.match(code, /InputThread input;\s*run_capture\(source\)/, 'stdin EOF must be observed during activation, not just afterward');
});
test('self-contained target build has static runtime and exact output path', () => {
  assert.ok(fs.existsSync(path.join(root, 'native/windows/CMakeLists.txt')), 'native build missing');
  const build = read('CMakeLists.txt');
  assert.match(build, /win32-x64/);
  assert.match(build, /chdss-audio/);
  assert.match(build, /MSVC_RUNTIME_LIBRARY/);
  assert.match(build, /-static/);
});

test('native build hashing does not depend on inherited PowerShell module paths', () => {
  const build = read('build.ps1');
  assert.doesNotMatch(build, /Get-FileHash/);
  assert.match(build, /System\.Security\.Cryptography\.SHA256/);
  assert.match(build, /ComputeHash/);
});
