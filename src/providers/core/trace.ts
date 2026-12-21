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
