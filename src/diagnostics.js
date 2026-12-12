import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * The diagnostics build is the same application with one flag in its packaged package.json
 * (`npm run dist:win:diagnostics`). It writes a detailed log of everything it does, one file per
 * launch. CHDSS_DIAGNOSTICS=1 turns the same logging on in any build.
 */
export function diagnosticsEnabled({ env = process.env, manifest } = {}) {
  if (env.CHDSS_DIAGNOSTICS === '1') return true;
  if (env.CHDSS_DIAGNOSTICS === '0') return false;
  if (manifest === undefined) {
    try { manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')); }
    catch { manifest = null; }
  }
  return manifest?.chdssBuild === 'diagnostics';
}

/**
 * Where session logs go, in order of preference. The portable Windows executable unpacks itself into
 * a temporary folder; its launcher leaves the folder the .exe really lives in in PORTABLE_EXECUTABLE_DIR.
 * A log beside the .exe is the one place its owner will find without instructions.
 */
export function sessionLogDirectories({ env = process.env, appLogs }) {
  const places = [];
  if (env.CHDSS_LOG_DIR) places.push(env.CHDSS_LOG_DIR);
  if (env.PORTABLE_EXECUTABLE_DIR) places.push(join(env.PORTABLE_EXECUTABLE_DIR, 'CHDSS-Logs'));
  places.push(join(appLogs, 'sessions'));
  return places;
}

export const decibels = peak => peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dB` : '-inf dB';

/**
 * Counts the PCM the native helper delivers, so a session log shows where audio stopped: at the
 * helper (nothing or only silence arrives), or later (packets arrive but are not forwarded).
 */
export function createFlowMeter(now = () => performance.now()) {
  let packets = 0, bytes = 0, held = 0, peak = 0, longest = 0, last = 0, since = now();
  return {
    packet(samples) {
      const time = now();
      if (last) longest = Math.max(longest, time - last);
      last = time;
      packets++;
      bytes += samples.byteLength;
      const aligned = samples.byteOffset % 4 ? samples.slice() : samples;
      const values = new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 2);
      for (let i = 0; i < values.length; i++) { const level = Math.abs(values[i]); if (level > peak) peak = level; }
    },
    /** A packet that was not passed on because the studio window had not acknowledged earlier ones. */
    held() { held++; },
    summary() {
      const time = now();
      const seconds = ((time - since) / 1000).toFixed(1);
      const text = packets
        ? `audio from helper, last ${seconds} s: ${packets} packets (${(bytes / 8 / 48000).toFixed(2)} s of audio), peak ${decibels(peak)}, longest wait ${Math.round(longest)} ms, ${held} not forwarded (studio window busy)`
        : `audio from helper, last ${seconds} s: NOTHING ARRIVED`;
      packets = 0; bytes = 0; held = 0; peak = 0; longest = 0; since = time;
      return text;
    }
  };
}

/**
 * Addresses in the log: private IPv4 says which adapter or network was used and identifies nobody.
 * A global IPv6 address identifies a device on the Internet, so only its network prefix is kept.
 */
export function maskAddress(address) {
  const text = String(address ?? '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text);
  if (mapped) return mapped[1];
  if (!text.includes(':') || text === '::1' || /^fe80:/i.test(text)) return text;
  return `${text.split(':').slice(0, 2).join(':')}:… (IPv6)`;
}

/** A short, non-secret label for a viewer in the log. */
export const shortId = id => String(id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'unknown';
