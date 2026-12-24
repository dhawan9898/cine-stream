// adb helpers for one booted emulator.
import { execFileSync, spawnSync } from 'node:child_process';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function adb(args, opts = {}) {
  return execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000, ...opts });
}

/** A shell command on the device; never throws. */
export function sh(cmd) {
  const r = spawnSync('adb', ['shell', cmd], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
}

export function screencap() {
  return execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
}

export const key = code => sh(`input keyevent ${code}`);
export const pid = pkg => sh(`pidof ${pkg}`).split(/\s+/)[0] || '';
export const resumedActivity = () =>
  (sh('dumpsys activity activities').match(/(?:topResumedActivity|mResumedActivity)[^\n]*? ([\w.]+\/[\w.$]+)/) || [])[1] || '';

export function installedVersion(pkg) {
  const out = sh(`dumpsys package ${pkg}`);
  return { name: (out.match(/versionName=(\S+)/) || [])[1] || '', code: Number((out.match(/versionCode=(\d+)/) || [])[1] || 0) };
}

/** `am start -W`; returns the total launch time in ms (0 when it did not say). */
export function launch(pkg) {
  const out = sh(`am start -W -n ${pkg}/.MainActivity`);
  if (/Error/i.test(out)) throw new Error(out);
  return Number((out.match(/TotalTime: (\d+)/) || [])[1] || 0);
}

/** The state of the app's media session: { state, position } or null. */
export function mediaSession(pkg) {
  const out = sh('dumpsys media_session');
  const at = out.indexOf(`package=${pkg}`);
  if (at < 0) return null;
  const m = out.slice(at, at + 2000).match(/state=PlaybackState \{state=(\w+)(?:\(\d+\))?, position=(\d+)([^\n]*)/);
  if (!m) return null;
  // A player only reports its position when something changes; while it plays, the clock runs on from there.
  let position = Number(m[2]);
  const speed = Number((m[3].match(/speed=([\d.]+)/) || [])[1] || 0);
  const updated = Number((m[3].match(/updated=(\d+)/) || [])[1] || 0);
  if ((m[1] === 'PLAYING' || m[1] === '3') && updated) position += Math.max(0, Math.round((parseFloat(sh('cat /proc/uptime')) * 1000 - updated) * speed));
  return { state: m[1], position };
}

/** Taps the first node of the system UI (installer, permission dialogs) whose text matches. */
export async function tapSystem(pattern, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    sh('uiautomator dump /sdcard/ui.xml');
    const xml = sh('cat /sdcard/ui.xml');
    for (const node of xml.match(/<node [^>]*>/g) || []) {
      // A button can have both: "Auto" as its text and "Quality, Auto" as its description.
      const text = [/ text="([^"]+)"/, / content-desc="([^"]+)"/].map(re => (node.match(re) || [])[1]).find(t => t && pattern.test(t));
      const b = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
      if (b && text) {
        sh(`input tap ${(+b[1] + +b[3]) / 2} ${(+b[2] + +b[4]) / 2}`);
        return text;
      }
    }
    await sleep(1500);
  }
  return '';
}

/** Text of everything on screen that the system can read. */
export function screenText() {
  // A dump fails while the screen keeps moving; without this the one before it would be read again.
  sh('rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml');
  return [...sh('cat /sdcard/ui.xml').matchAll(/ (?:text|content-desc)="([^"]+)"/g)].map(m => m[1]).join(' | ');
}
