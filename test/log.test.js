import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLog } from '../src/log.js';

test('diagnostics are timestamped single lines in a local file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chdss-log-'));
  try {
    const log = createLog(() => join(dir, 'nested'), { now: () => new Date('2026-01-02T03:04:05.000Z') });
    log('share started: screen 1920x1080');
    log('audio failed: line one\nline two\r\nline three');
    log('x'.repeat(5000));
    const lines = (await readFile(join(dir, 'nested', 'chdss.log'), 'utf8')).trimEnd().split('\n');
    assert.equal(lines[0], '2026-01-02T03:04:05.000Z share started: screen 1920x1080');
    assert.equal(lines[1], '2026-01-02T03:04:05.000Z audio failed: line one line two line three');
    assert.equal(lines[2].length, '2026-01-02T03:04:05.000Z '.length + 1000);
    assert.equal(lines.length, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the log rotates once at 1 MB and never throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chdss-log-'));
  try {
    await writeFile(join(dir, 'chdss.log'), 'y'.repeat(1024 * 1024 + 1));
    const log = createLog(() => dir);
    log('after rotation');
    assert.ok((await stat(join(dir, 'chdss.log.1'))).size > 1024 * 1024);
    assert.match(await readFile(join(dir, 'chdss.log'), 'utf8'), /^\S+ after rotation\n$/);
    // An unusable location must not break sharing.
    const broken = createLog(() => { throw new Error('no logs directory'); });
    assert.doesNotThrow(() => broken('ignored'));
    const file = createLog(() => join(dir, 'chdss.log', 'not-a-directory'));
    assert.doesNotThrow(() => file('ignored'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the diagnostics build keeps one complete log file for every launch', async () => {
  const { createSessionLog, sessionStamp } = await import('../src/log.js');
  const dir = await mkdtemp(join(tmpdir(), 'chdss-session-'));
  try {
    const first = new Date(2026, 11, 12, 9, 5, 7);
    assert.equal(sessionStamp(first), '2026-12-12_09-05-07');
    const session = createSessionLog(() => [join(dir, 'CHDSS-Logs')], { now: () => first });
    session.log('CHDSS 3.0.6 diagnostics build started');
    session.log('helper: capturing\n[1234 chrome.exe]');
    assert.equal(session.path, join(dir, 'CHDSS-Logs', 'CHDSS-session-2026-12-12_09-05-07.log'));
    assert.equal(session.directory, join(dir, 'CHDSS-Logs'));
    const lines = (await readFile(session.path, 'utf8')).trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[0], `${first.toISOString()} CHDSS 3.0.6 diagnostics build started`);
    assert.equal(lines[1], `${first.toISOString()} helper: capturing [1234 chrome.exe]`);
    // The next launch gets its own file; the first one is kept.
    const second = createSessionLog(() => [join(dir, 'CHDSS-Logs')], { now: () => new Date(2026, 11, 12, 9, 6, 0) });
    second.log('second launch');
    assert.notEqual(second.path, session.path);
    assert.equal((await readFile(session.path, 'utf8')).trimEnd().split('\n').length, 2);
    assert.match(await readFile(second.path, 'utf8'), /second launch\n$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a session log falls back when its folder cannot be used, stays bounded and never throws', async () => {
  const { createSessionLog } = await import('../src/log.js');
  const dir = await mkdtemp(join(tmpdir(), 'chdss-session-'));
  try {
    await writeFile(join(dir, 'blocked'), 'a file, not a folder');
    const session = createSessionLog(() => [join(dir, 'blocked', 'CHDSS-Logs'), join(dir, 'fallback')], { now: () => new Date(2026, 0, 2, 3, 4, 5), limit: 200 });
    session.log('first');
    assert.equal(session.directory, join(dir, 'fallback'));
    for (let n = 0; n < 20; n++) session.log('x'.repeat(60));
    const text = await readFile(session.path, 'utf8');
    assert.ok(text.length < 400, 'stops at its size limit');
    assert.match(text, /log size limit reached; nothing more is recorded for this session\n$/);

    // Only the newest sessions are kept, and only files this log created are ever removed.
    const logs = join(dir, 'many');
    await writeFile(join(dir, 'keep-me.txt'), 'unrelated');
    for (let n = 1; n <= 4; n++) createSessionLog(() => [logs], { now: () => new Date(2026, 0, n, 0, 0, 0), keep: 3 }).log(`session ${n}`);
    await writeFile(join(logs, 'notes.txt'), 'unrelated');
    createSessionLog(() => [logs], { now: () => new Date(2026, 0, 5, 0, 0, 0), keep: 3 }).log('session 5');
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual((await readdir(logs)).sort(), ['CHDSS-session-2026-01-03_00-00-00.log', 'CHDSS-session-2026-01-04_00-00-00.log', 'CHDSS-session-2026-01-05_00-00-00.log', 'notes.txt']);

    const nowhere = createSessionLog(() => [join(dir, 'blocked', 'x')]);
    assert.doesNotThrow(() => nowhere.log('ignored'));
    assert.equal(nowhere.path, null);
    const broken = createSessionLog(() => { throw new Error('no folders'); });
    assert.doesNotThrow(() => broken.log('ignored'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
