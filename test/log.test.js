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
