import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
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

const pad = value => String(value).padStart(2, '0');
/** Local time, sortable, and valid in a Windows file name. */
export const sessionStamp = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;

/**
 * The diagnostics build keeps one complete log file per launch, so a session can be sent as it is.
 *
 * `directories()` lists places to try in order (next to the portable executable first). Every line is
 * written synchronously: what was logged before a crash is on disk. A session stops logging at `limit`
 * bytes, and only the newest `keep` session files are kept. Same privacy rule as above: no invitation
 * tokens, passwords, keys or window titles. Logging must never break sharing.
 */
export function createSessionLog(directories, { now = () => new Date(), limit = 32 * 1024 * 1024, keep = 50, prefix = 'CHDSS-session-' } = {}) {
  const name = `${prefix}${sessionStamp(now())}.log`;
  let path = null;
  let directory = null;
  let opened = false;
  let written = 0;
  let full = false;
  const open = () => {
    if (opened) return;
    opened = true;
    let candidates = [];
    try { candidates = [...directories()]; } catch { /* Nowhere to write: stay silent. */ }
    for (const candidate of candidates) {
      try {
        mkdirSync(candidate, { recursive: true });
        appendFileSync(join(candidate, name), '');
        directory = candidate;
        path = join(candidate, name);
        break;
      } catch { /* Read-only or missing: try the next place. */ }
    }
    if (!path) return;
    try {
      const sessions = readdirSync(directory).filter(file => file.startsWith(prefix) && file.endsWith('.log')).sort();
      for (const old of sessions.slice(0, Math.max(0, sessions.length - keep))) if (old !== name) unlinkSync(join(directory, old));
    } catch { /* Old sessions are only tidied when that is possible. */ }
  };
  const log = message => {
    try {
      open();
      if (!path || full) return;
      let line = `${now().toISOString()} ${String(message).replace(/[\r\n]+/g, ' ').slice(0, 4000)}\n`;
      if (written + line.length > limit) { full = true; line = `${now().toISOString()} log size limit reached; nothing more is recorded for this session\n`; }
      appendFileSync(path, line);
      written += line.length;
    } catch { /* Diagnostics are optional. */ }
  };
  return { log, get path() { open(); return path; }, get directory() { open(); return directory; } };
}
