import test from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:os';
import { prioritize } from '../src/priority.js';

const processes = [{ pid: 1, type: 'Browser' }, { pid: 2, type: 'GPU' }, { pid: 3, type: 'Tab' }, { pid: 4, type: 'Utility' }];

test('while sharing on Windows the capturing and encoding processes run above normal priority', () => {
  const set = [];
  const setPriority = (pid, value) => { if (pid === 2) throw new Error('access denied'); set.push([pid, value]); };
  assert.equal(prioritize(processes, true, { platform: 'win32', setPriority }), 2);
  assert.deepEqual(set, [[1, constants.priority.PRIORITY_ABOVE_NORMAL], [3, constants.priority.PRIORITY_ABOVE_NORMAL]]);
  prioritize(processes, false, { platform: 'win32', setPriority });
  assert.deepEqual(set.at(-1), [3, constants.priority.PRIORITY_NORMAL]);
});

test('other systems are left alone', () => {
  assert.equal(prioritize(processes, true, { platform: 'darwin', setPriority: () => assert.fail('must not be called') }), 0);
});
