import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const LIMIT = 1024 * 1024;

/**
 * Append-only local diagnostics: one timestamped line per event, rotated once at 1 MB.
 * Never logs invitation tokens, passwords, keys or window titles. Logging must never break sharing.
 */
export function createLog(directory, { now = () => new Date(), name = 'chdss.log' } = {}) {
  let path;
  return message => {
    try {
      if (!path) { const dir = directory(); mkdirSync(dir, { recursive: true }); path = join(dir, name); }
      try { if (statSync(path).size > LIMIT) renameSync(path, `${path}.1`); } catch { /* No log yet. */ }
      const line = String(message).replace(/[\r\n]+/g, ' ').slice(0, 1000);
      appendFileSync(path, `${now().toISOString()} ${line}\n`);
    } catch { /* Diagnostics are optional. */ }
  };
}
