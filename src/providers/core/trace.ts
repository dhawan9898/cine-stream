// trace.ts - Why a provider answered nothing.
//
// A provider that finds no stream answers null, and most swallow their own failures to do so (a lane
// that 429s, a payload that will not decrypt, a probe that finds a dead CDN). From outside, all of
// those look like "this title is not there". A provider names the reason here at the point it gives
// up; whoever is listening (the benchmark, a debug build) learns it. Nobody listens in the app, so a
// note costs one null check.

type TraceSink = (providerId: string, note: string) => void;

let sink: TraceSink | null = null;

/** Starts (or, with null, stops) receiving notes. */
export function setTraceSink(next: TraceSink | null): void {
  sink = next;
}

/** Records why `providerId` is about to answer nothing (or skipped something). Short, no URLs with tokens. */
export function traceNote(providerId: string, note: string): void {
  sink?.(providerId, note);
}

/** The note for a host that is resting after a 429 or an outage. The benchmark reads the seconds back. */
export function restingNote(what: string, ms: number): string {
  return `${what} resting ${Math.ceil(ms / 1000)}s`;
}

/** Seconds a resting note names, or null for any other note. */
export function restingSeconds(note: string): number | null {
  const m = / resting (\d+)s/.exec(note);
  return m ? Number(m[1]) : null;
}
