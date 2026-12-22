import { constants, setPriority as setProcessPriority } from 'node:os';

/**
 * Windows: a game that keeps every core busy must not make the broadcast stutter. While sharing, the
 * processes that capture, encode and send run slightly above ordinary programs, the way streaming
 * software does by default. The audio helper takes care of itself (see native/windows). macOS only
 * lets an administrator raise priorities, and schedules media threads well without it.
 */
export function prioritize(processes, active, { platform = process.platform, setPriority = setProcessPriority } = {}) {
  if (platform !== 'win32') return 0;
  const { PRIORITY_ABOVE_NORMAL, PRIORITY_NORMAL } = constants.priority;
  let changed = 0;
  for (const { pid, type } of processes) {
    if (!['Browser', 'Tab', 'GPU'].includes(type)) continue;
    try { setPriority(pid, active ? PRIORITY_ABOVE_NORMAL : PRIORITY_NORMAL); changed++; } catch { /* Sharing works without it. */ }
  }
  return changed;
}
