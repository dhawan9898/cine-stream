// race.ts - Runs one lookup's plan (planner.ts) and collects the streams it finds.
//
// Providers run as the plan says; what they return is either a direct stream (checked - right film,
// real quality and languages - then collected) or an embed page (queued for the sniffer). The race
// ends at the first of:
//   - a good stream is in hand: after EARLY_EXIT_GRACE_MS when nothing can beat it (an original print
//     of 1080p or more with the title's language, or not known to lack it), after QUALITY_WAIT_MS otherwise;
//   - everyone has answered, every sniff is over and every check is done;
//   - RESOLVE_DEADLINE_MS, or the caller's signal.
// When it ends, every request and sniff still running is cancelled.
import { reportError } from '../../services/errorReporter.ts';
import type { ExtractParams, ExtractedStream, StreamExtractor } from '../core/types.ts';
import { manifestOf } from '../core/manifest.ts';
import { markBackground } from '../core/hostLimiter.ts';
import { playbackRecord } from '../core/playbackRecord.ts';
import { HttpError, isRateLimited } from '../core/http.ts';
import { recordTiming } from '../service/timings.ts';
import { isGoodEnough, normalizeLanguages, wantedLanguage } from './election.ts';
import type { RacePlan } from './planner.ts';
import { SniffQueue } from './sniffQueue.ts';

export const RACE_LIMITS = {
  /** Per provider; multi-hop scrapers (search -> seasons -> episodes -> servers) get longer. */
  providerTimeoutMs: 6000,
  multiHopTimeoutMs: 9000,
  /** A working embed gives its stream in about 5 s; waiting longer only delays the next one. */
  sniffTimeoutMs: 9000,
  deadlineMs: 14000,
  earlyExitGraceMs: 250,
  /** The best stream in hand can still be beaten (below 1080p, theatrical, wrong language). */
  qualityWaitMs: 2000,
  /** Streams still being checked when the race would end get this long. */
  checkWaitMs: 1500,
  maxSniffs: 4,
  sniffConcurrency: 3,
  unhedgedSniffs: 2
};

export interface RaceParams extends ExtractParams {
  allowSniff?: boolean;
  preferredServerId?: string;
  /** Told about every embed page a provider returned (never played; sniffed or saved). */
  onEmbed?: (embed: ExtractedStream) => void;
  /** Nobody is waiting (a speculative lookup): requests and sniffs yield to the user's own. */
  sniffBackground?: boolean;
  /** Wait for every provider (or the deadline) instead of ending soon after a good stream: a search for more servers, not for what to play. */
  gatherAll?: boolean;
}

export interface RaceDeps {
  /** Right film and real facts (see registry#checkStream); false drops the stream. */
  check: (stream: ExtractedStream, signal: AbortSignal) => Promise<boolean>;
  sniff: (embed: ExtractedStream, signal: AbortSignal, background: boolean) => Promise<ExtractedStream | null>;
  recordResult: (providerId: string, ok: boolean, ms?: number) => void;
  expectedMs: (serverId: string) => number;
  hedgeDelayMs: (serverId: string) => number;
  /** Claims a half-open breaker probe slot at launch; returns true if claimed. */
  acquireProbe?: (providerId: string) => boolean;
  /** Releases a claimed half-open probe slot when the lookup ends without a provider outcome. */
  releaseProbe?: (providerId: string) => void;
  /** Current circuit breaker state for preventing concurrent duplicate half-open probes. */
  state?: (providerId: string) => 'closed' | 'open' | 'half-open';
}

interface ProviderOutcome {
  probeHeld: boolean;
  recorded: boolean;
  extractDone: boolean;
  extractEmpty: boolean;
  extractRateLimited: boolean;
  pendingEmbeds: number;
  sniffFailed: number;
}

type Timer = ReturnType<typeof setTimeout> | undefined;

/**
 * A provider failure that says nothing new about the provider's code: a cancellation, a rate limit
 * (the host limiter already pauses the site), or the site's firewall refusing this network. These are
 * not sent to the error report; anything else thrown is (a changed site, a bug).
 */
export function isExpectedProviderError(err: unknown): boolean {
  if (isRateLimited(err)) return true;
  if (err instanceof HttpError && err.edgeBlocked) return true;
  return err instanceof Error && /abort|timeout/i.test(`${err.name} ${err.message}`);
}

export class Race {
  private readonly found: ExtractedStream[] = [];
  private readonly ctl = new AbortController();
  private readonly sniffs: SniffQueue;
  private readonly startedAt = Date.now();
  private readonly canSniff: boolean;
  private pendingExtract: number;
  private verifying = 0;
  private othersStarted: boolean;
  private done = false;
  private checksDeadline = 0;
  private timers: { grace: Timer; deadline: Timer; headStart: Timer } = { grace: undefined, deadline: undefined, headStart: undefined };
  private graceSettled = false;
  private graceEndsAt = 0;
  private readonly outcomes = new Map<string, ProviderOutcome>();
  private readonly embedExtractMs = new Map<string, number>();
  private readonly activeProviders: Set<string>;
  private resolve!: (streams: ExtractedStream[]) => void;
  private readonly onExternalAbort = () => this.finish();
  private readonly plan: RacePlan;
  private readonly params: RaceParams;
  private readonly deps: RaceDeps;
  private readonly limits: typeof RACE_LIMITS;

  constructor(plan: RacePlan, params: RaceParams, deps: RaceDeps, limits = RACE_LIMITS) {
    this.plan = plan;
    this.params = params;
    this.deps = deps;
    this.limits = limits;
    this.canSniff = params.allowSniff !== false;
    this.pendingExtract = plan.head.length + plan.rest.length;
    this.activeProviders = new Set([...plan.head, ...plan.rest].map(p => p.id));
    this.othersStarted = plan.rest.length === 0 || plan.headStartMs <= 0;
    // A speculative lookup's requests yield to the user's own (see hostLimiter.ts).
    if (params.sniffBackground) markBackground(this.ctl.signal);
    this.sniffs = new SniffQueue({
      sniff: embed => deps.sniff(embed, this.ctl.signal, Boolean(params.sniffBackground)),
      onResult: (embed, stream, ms) => this.onSniffed(embed, stream, ms),
      expectedMs: deps.expectedMs,
      hedgeDelayMs: deps.hedgeDelayMs,
      favouriteId: params.preferredServerId,
      maxAttempts: limits.maxSniffs,
      concurrency: limits.sniffConcurrency,
      unhedged: limits.unhedgedSniffs
    });
  }

  /** Every checked direct stream found, in the order they were found. */
  run(): Promise<ExtractedStream[]> {
    return new Promise(resolve => {
      this.resolve = resolve;
      const external = this.params.signal;
      this.timers.deadline = setTimeout(() => this.finish(), this.limits.deadlineMs);
      if (this.pendingExtract === 0 || external?.aborted) { this.finish(); return; }
      external?.addEventListener('abort', this.onExternalAbort, { once: true });
      const first = this.othersStarted ? [...this.plan.head, ...this.plan.rest] : this.plan.head;
      this.launch(first);
      if (!this.othersStarted) this.timers.headStart = setTimeout(() => this.startOthers(), this.plan.headStartMs);
    });
  }

  // ---- lifecycle ----------------------------------------------------------------------

  private launch(providers: StreamExtractor[]): void {
    // Every early embed is queued before any sniff starts, so the best-ranked ones get the WebViews.
    providers.forEach(p => this.queueKnownEmbed(p));
    this.sniffs.pump();
    providers.forEach(p => this.runProvider(p));
  }

  /** The rest of the plan: after the head start, or as soon as the head group came up empty. */
  private startOthers(): void {
    if (this.othersStarted || this.done) return;
    this.othersStarted = true;
    if (this.timers.headStart) clearTimeout(this.timers.headStart);
    this.launch(this.plan.rest);
    this.maybeFinish();
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    this.params.signal?.removeEventListener('abort', this.onExternalAbort);
    this.ctl.abort();
    this.sniffs.stop();
    Object.values(this.timers).forEach(t => t && clearTimeout(t));
    for (const id of this.outcomes.keys()) this.releaseIfHeld(id);
    this.resolve(this.found.filter(s => !s.isFallbackEmbed));
  }

  private outcomeOf(id: string): ProviderOutcome {
    let o = this.outcomes.get(id);
    if (!o) {
      o = {
        probeHeld: false,
        recorded: false,
        extractDone: false,
        extractEmpty: false,
        extractRateLimited: false,
        pendingEmbeds: 0,
        sniffFailed: 0
      };
      this.outcomes.set(id, o);
    }
    return o;
  }

  private recordOnce(id: string, ok: boolean, ms?: number): void {
    const o = this.outcomeOf(id);
    if (o.recorded) return;
    o.recorded = true;
    o.probeHeld = false;
    this.deps.recordResult(id, ok, ms);
  }

  private releaseIfHeld(id: string): void {
    const o = this.outcomes.get(id);
    if (o?.probeHeld) {
      o.probeHeld = false;
      this.deps.releaseProbe?.(id);
    }
  }

  private maybeRecordFailure(id: string): void {
    const o = this.outcomes.get(id);
    if (!o || o.recorded) return;
    if (!o.extractDone && this.activeProviders.has(id)) return;
    if (o.pendingEmbeds > 0) return;
    if (o.sniffFailed > 0) {
      if (!this.params.sniffBackground) this.recordOnce(id, false);
      else this.releaseIfHeld(id);
      return;
    }
    if (o.extractEmpty && !o.extractRateLimited && !this.params.sniffBackground) {
      this.recordOnce(id, false);
      return;
    }
    this.releaseIfHeld(id);
  }

  /** Ends the race when nothing is left that could still find a stream. */
  private maybeFinish(): void {
    if (this.done) return;
    const nothingInFlight = this.verifying === 0 && this.sniffs.active === 0;
    if (!this.othersStarted) {
      const headDone = this.pendingExtract <= this.plan.rest.length;
      // The head group came up empty: no need to sit out the rest of its head start.
      if (headDone && nothingInFlight && this.sniffs.waiting === 0 && this.found.length === 0) this.startOthers();
      return;
    }
    if (this.pendingExtract === 0 && nothingInFlight && this.sniffs.settled) this.finish();
  }

  /** A stream is in hand: decide how much longer the race is worth. */
  private finishSoon(): void {
    if (this.params.gatherAll) return;
    const { preferredServerId } = this.params;
    if (preferredServerId && !this.found.some(s => s.serverId === preferredServerId)) return;
    const mains = this.found.filter(s => !s.isFallbackEmbed);
    if (mains.length === 0) return;
    const wanted = wantedLanguage(this.params.language);
    // A provider whose streams keep failing once playing is worth waiting past for a little longer.
    const settled = mains.some(s => isGoodEnough(s, wanted) && !playbackRecord.demoted(s.serverId));
    const delay = settled ? this.limits.earlyExitGraceMs : this.limits.qualityWaitMs;
    const targetAt = Date.now() + delay;
    if (this.timers.grace) {
      if (!settled || this.graceSettled || this.checksDeadline > 0 || targetAt >= this.graceEndsAt) return;
      clearTimeout(this.timers.grace);
    }
    this.graceSettled = settled;
    this.graceEndsAt = targetAt;
    this.timers.grace = setTimeout(() => this.finishWhenChecked(), delay);
  }

  /** Streams found but still being checked are not thrown away by the end of the race. */
  private finishWhenChecked(): void {
    if (this.done) return;
    if (this.verifying > 0) {
      this.checksDeadline ||= Date.now() + this.limits.checkWaitMs;
      if (Date.now() < this.checksDeadline) {
        this.timers.grace = setTimeout(() => this.finishWhenChecked(), 100);
        return;
      }
    }
    this.finish();
  }

  // ---- inputs ---------------------------------------------------------------------------

  /** A direct stream counts once its check passes; checks run side by side with the race. */
  private accept(stream: ExtractedStream): void {
    this.verifying++;
    void this.deps.check(stream, this.ctl.signal).catch(() => true).then(ok => {
      this.verifying--;
      if (this.done) return;
      if (ok) {
        this.found.push(normalizeLanguages(stream));
        this.finishSoon();
      }
      this.maybeFinish();
    });
  }

  private onSniffed(embed: ExtractedStream, stream: ExtractedStream | null, ms: number): void {
    const { params } = this;
    const id = embed.serverId ?? 'unknown';
    recordTiming({ phase: 'sniff', ms, serverId: embed.serverId, titleId: params.id, title: params.title, outcome: stream ? 'sniffed' : 'failed' });
    const o = this.outcomeOf(id);
    if (o.pendingEmbeds > 0) o.pendingEmbeds--;
    if (stream) {
      const totalMs = (this.embedExtractMs.get(embed.url) ?? 0) + ms;
      this.embedExtractMs.delete(embed.url);
      this.recordOnce(id, true, totalMs);
      this.accept({ ...stream, serverId: embed.serverId, serverName: embed.serverName, resolveMs: Date.now() - this.startedAt });
    } else {
      o.sniffFailed++;
      this.maybeRecordFailure(id);
    }
    this.maybeFinish();
  }

  /** Queues the provider's embed page right away when it can name it without a request. */
  private queueKnownEmbed(provider: StreamExtractor): void {
    if (!this.canSniff || !provider.embedUrl) return;
    let url: string | null = null;
    try { url = provider.embedUrl(this.params); } catch { /* no fixed page */ }
    if (!url || this.plan.blockedEmbeds.has(url)) return;
    const early: ExtractedStream = { url, format: 'hls', isFallbackEmbed: true, serverId: provider.id, serverName: provider.name };
    this.params.onEmbed?.(early);
    if (this.sniffs.add(early)) this.outcomeOf(provider.id).pendingEmbeds++;
  }

  private runProvider(provider: StreamExtractor): void {
    const { params } = this;
    const limitMs = manifestOf(provider).costHint === 'multi-hop' ? this.limits.multiHopTimeoutMs : this.limits.providerTimeoutMs;
    const outcome = this.outcomeOf(provider.id);
    const isHalfOpen = this.deps.state?.(provider.id) === 'half-open';
    if (isHalfOpen) {
      const claimed = this.deps.acquireProbe?.(provider.id) ?? true;
      if (!claimed && provider.id !== params.preferredServerId) {
        this.pendingExtract--;
        this.maybeFinish();
        return;
      }
      if (claimed) outcome.probeHeld = true;
    } else if (this.deps.acquireProbe?.(provider.id)) {
      outcome.probeHeld = true;
    }
    // Each provider gets its own signal, cancelled with the race or when its time is up. Before, a
    // provider past its time was only no longer waited for: it kept walking lanes and pages (and spending
    // host budget other lookups needed) until the whole race ended.
    const own = new AbortController();
    const cancel = () => own.abort();
    if (this.ctl.signal.aborted) own.abort();
    else this.ctl.signal.addEventListener('abort', cancel, { once: true });
    if (params.sniffBackground) markBackground(own.signal);
    let timer: Timer;
    const timeout = new Promise<null>(r => { timer = setTimeout(() => { r(null); own.abort(); }, limitMs); });
    const startedAt = Date.now();
    let rateLimited = false;
    let threw = false;
    const manifest = manifestOf(provider);
    const call: ExtractParams = { ...params, signal: own.signal };
    // Providers that report every server/lane they found hand all of them over (alternates for the
    // player); the rest give their single best.
    const attempt = (async (): Promise<ExtractedStream[]> => {
      if (provider.extractAll) return provider.extractAll(call);
      const one = await provider.extract(call);
      return one ? [one] : [];
    })();

    Promise.race([attempt, timeout])
      .catch(err => {
        threw = true;
        if (isRateLimited(err)) rateLimited = true;
        // Thrown, not just "nothing found": a broken provider or site (see isExpectedProviderError).
        if (!own.signal.aborted && manifest.trust !== 'self-hosted' && !isExpectedProviderError(err)) {
          reportError('provider', err, { provider: provider.id, title: params.title, id: params.id, type: params.type, season: params.season, episode: params.episode, ms: Date.now() - startedAt });
        }
        return null;
      })
      .then(result => {
        clearTimeout(timer);
        if (this.done) return;
        const elapsed = Date.now() - startedAt;
        const streams = (result ?? []).filter(s => s && s.url && s.url.trim().length > 0);
        const directs = streams.filter(s => !s.isFallbackEmbed);
        recordTiming({
          phase: 'extract', ms: elapsed, serverId: provider.id, titleId: params.id, title: params.title,
          outcome: streams.length === 0 ? (elapsed >= limitMs - 50 ? 'timeout' : 'none') : directs.length > 0 ? 'direct' : 'embed'
        });
        outcome.extractDone = true;
        // An empty answer to a background lookup or a rate limit is often the host limiter refusing
        // a request or resting after a 429: it must not open the provider's breaker.
        if (streams.length === 0) {
          // A time-out answers null without having thrown.
          outcome.extractEmpty = !(manifest.partialCatalog && !threw && result !== null);
          outcome.extractRateLimited = rateLimited;
          this.maybeRecordFailure(provider.id);
          return;
        }
        if (directs.length > 0) this.recordOnce(provider.id, true, elapsed);
        const ttl = manifest.linkTtlMs;
        for (const stream of streams) {
          const tagged: ExtractedStream = {
            ...stream,
            serverId: stream.serverId || provider.id,
            serverName: stream.serverName || provider.name,
            resolveMs: elapsed,
            ...(ttl !== undefined && stream.revalidateAfterMs === undefined ? { revalidateAfterMs: ttl } : {})
          };
          if (!tagged.isFallbackEmbed) this.accept(tagged);
          else if (!this.plan.blockedEmbeds.has(tagged.url)) {
            // Neither a success nor a failure until it is sniffed (or cannot be: a prefetch, the web).
            params.onEmbed?.(tagged);
            if (this.canSniff && this.sniffs.add(tagged)) {
              this.embedExtractMs.set(tagged.url, elapsed);
              this.outcomeOf(tagged.serverId ?? provider.id).pendingEmbeds++;
            }
          }
        }
        if (directs.length === 0) this.maybeRecordFailure(provider.id);
      })
      .finally(() => {
        this.ctl.signal.removeEventListener('abort', cancel);
        this.pendingExtract--;
        this.sniffs.pump();
        this.maybeFinish();
      });
  }
}
