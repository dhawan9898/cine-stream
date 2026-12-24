// registry.ts - The providers, what has been learned about them, and the lookup that uses them.
//
// It owns the provider list (built-in sources plus the remote config's), their learned speed and
// health (providerStats.ts), and which provider played each title last time. A lookup is planned
// (planner.ts), run (race.ts), and its streams checked (right film, real quality and languages) and
// elected (election.ts).
import { reportError } from '../../services/errorReporter.ts';
import type { StreamExtractor, ExtractedStream } from '../core/types.ts';
import { manifestOf, priorMs, strongFor, trustRank } from '../core/manifest.ts';
import { compareStreams, electionContext, elect, normalizeLanguages, type ElectionContext } from './election.ts';
import { planRace } from './planner.ts';
import { RACE_LIMITS, Race, type RaceParams } from './race.ts';
import { sniffDirectStream } from './webSniffer.ts';
import { ProviderStats } from '../core/providerStats.ts';
import { getProviderOverride, isProviderEnabled, subscribeProviderConfig, type ProviderConfig } from '../core/providerConfig.ts';
import { ApiExtractor } from '../sources/apiProvider.ts';
import { StremioAddonSource } from '../sources/stremioAddon.ts';
import { SOURCES } from '../sources/catalog.ts';
import { filterBestPrintStreams } from '../core/printClassifier.ts';
import { inspectStream, isWrongLength } from '../core/streamCheck.ts';
import { playbackRecord } from '../core/playbackRecord.ts';


const HEALTH_KEY = 'cinestream_provider_stats_v2';
const FAILS_BEFORE_COOLDOWN = 3;
const COOLDOWN_MS = 10 * 60 * 1000;

/** Head start (ms of expected time) for a provider whose manifest says it suits the title (kind/language). */
const PRIMARY_BIAS_MS = 1500;
// How long the film's runtime may take to arrive (it is usually cached from the title page).
const RUNTIME_WAIT_MS = 2000;

type Sniffer = (embed: ExtractedStream, signal?: AbortSignal, background?: boolean, timeoutMs?: number) => Promise<ExtractedStream | null>;

export class ExtractorRegistry {
  private extractors: StreamExtractor[] = [];
  private sniffer: Sniffer = (embed, signal, background, timeoutMs = RACE_LIMITS.sniffTimeoutMs) =>
    sniffDirectStream(embed, timeoutMs, signal, background);
  // Learned speed and reliability per provider; also the circuit breaker (see providerStats.ts).
  private stats = new ProviderStats({
    storageKey: HEALTH_KEY,
    failsToOpen: FAILS_BEFORE_COOLDOWN,
    baseBackoffMs: COOLDOWN_MS / 20,
    maxBackoffMs: COOLDOWN_MS,
    saveDebounceMs: 200
  });
  // The film's TMDB runtime in minutes (set by streamResolver.ts), to tell a wrong title by its length.
  private runtimeLookup: (id: number) => Promise<number | undefined> = async () => undefined;
  // Reads a stream's playlist (see streamCheck.ts); a registry without the default providers (tests) skips it.
  private inspect: typeof inspectStream = inspectStream;

  setStreamInspector(fn: typeof inspectStream) {
    this.inspect = fn;
  }

  setRuntimeLookup(fn: (id: number) => Promise<number | undefined>) {
    this.runtimeLookup = fn;
  }

  /** Providers that mostly add dubbed releases (Movierulz): they start playback only when nothing else ties with them. */
  private languagesOnly(s: ExtractedStream): boolean {
    const e = s.serverId ? this.extractors.find(x => x.id === s.serverId) : undefined;
    return Boolean(e && manifestOf(e).languagesOnly);
  }

  /**
   * The fixed order the election falls back on when streams tie on print, resolution and language:
   * suits the title (kind / language), trust, the manifest's expected speed (with the remote-config
   * bias), registration order. Learned speed is left out on purpose: it drifts from one lookup to the
   * next, and the played provider must not change with it.
   */
  private providerOrder(title: { type: 'movie' | 'tv'; language?: string }): (serverId: string | undefined) => number[] {
    return serverId => {
      const index = this.extractors.findIndex(x => x.id === serverId);
      if (index < 0) return [1, 1, 2, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
      const e = this.extractors[index];
      return [strongFor(e, title) ? 0 : 1, Number(manifestOf(e).languagesOnly === true), trustRank(e), priorMs(e) - (getProviderOverride(e.id)?.bias ?? 0), index];
    };
  }

  private election(params: { id: number; type: 'movie' | 'tv'; language?: string }): ElectionContext {
    return electionContext(params.language, { providerOrder: this.providerOrder(params), demoted: id => playbackRecord.demoted(id) });
  }

  /**
   * Looks inside a found stream: drops one whose length does not fit the film (another title), and
   * notes its real height for the final pick. Unknown length or an unreadable playlist passes.
   */
  private async checkStream(stream: ExtractedStream, runtime: Promise<number | undefined>, title: { id: number; title?: string }, signal?: AbortSignal): Promise<boolean> {
    const facts = await this.inspect(stream, signal).catch(() => ({}) as Awaited<ReturnType<typeof inspectStream>>);
    if (facts.height) stream.height = facts.height;
    // What the playlist itself declares beats any label the provider put on the stream.
    if (facts.languages?.length) stream.languages = facts.languages;
    if (facts.dead) return false;
    if (facts.minutes == null) return true;
    const expected = await runtime;
    if (!isWrongLength(facts.minutes, expected)) return true;
    // Not counted against the provider: a wrong title is about this film (often a regional one sharing
    // its name with another), and three of them must not switch a good provider off for every title.
    reportError('provider', `${stream.serverName ?? stream.serverId} gave a different title (${Math.round(facts.minutes)} min, film is ${expected} min)`, {
      provider: stream.serverId, title: title.title, id: title.id
    });
    return false;
  }

  // `ms` is the time from the request to a playable stream (successes only).
  private recordResult(id: string, ok: boolean, ms?: number) {
    // No network says nothing about the provider.
    if (!ok && typeof navigator !== 'undefined' && navigator.onLine === false) return;
    this.stats.record(id, ok, ms);
  }

  /** What has been learned so far, for diagnostics. */
  providerStats() {
    return this.stats.snapshot();
  }

  setSniffer(fn: Sniffer) {
    this.sniffer = fn;
  }

  constructor(withDefaults = true) {
    if (!withDefaults) {
      this.inspect = async () => ({});
      return;
    }
    // Built-in sources (sources/catalog.ts), proven ones first: registration order breaks ties.
    for (const source of SOURCES) this.register(source.create());
    // Remote config: kill switch, new hosts, API providers (see providerConfig.ts).
    subscribeProviderConfig(cfg => this.applyConfig(cfg));
  }

  private configured = new Set<string>();

  private applyConfig(cfg: ProviderConfig) {
    // Hosts and mirrors of the built-in providers.
    for (const e of this.extractors) {
      const o = cfg.providers[e.id];
      (e as { applyConfig?: (o: { mainUrl?: string; mirrors?: string[] }) => void }).applyConfig?.(o ?? {});
    }
    // Providers that exist only in the config: add new ones, drop ones that were removed.
    const addons = cfg.stremioAddons ?? [];
    const wantedIds = [
      ...cfg.apiProviders.map(a => a.id),
      ...addons.map(a => a.id)
    ];
    const wanted = new Set(wantedIds.filter(id => !this.extractors.some(e => e.id === id && !this.configured.has(id))));
    this.extractors = this.extractors.filter(e => !this.configured.has(e.id) || wanted.has(e.id));
    this.configured = new Set([...this.configured].filter(id => wanted.has(id)));
    for (const spec of cfg.apiProviders) {
      if (!wanted.has(spec.id)) continue;
      this.extractors = this.extractors.filter(e => e.id !== spec.id);
      this.extractors.push(new ApiExtractor(spec));
      this.configured.add(spec.id);
    }
    for (const spec of addons) {
      if (!wanted.has(spec.id)) continue;
      this.extractors = this.extractors.filter(e => e.id !== spec.id);
      this.extractors.push(new StremioAddonSource(spec));
      this.configured.add(spec.id);
    }
  }

  register(extractor: StreamExtractor) {
    this.extractors.push(extractor);
  }

  /** Whether `id` is a provider this app still uses (registered, and not switched off by the config). */
  isInUse(id: string): boolean {
    return isProviderEnabled(id) && this.extractors.some(e => e.id === id);
  }

  getAllExtractors(): StreamExtractor[] {
    return this.extractors.filter(e => isProviderEnabled(e.id) && (e.available?.() ?? true));
  }

  /**
   * The planner's one number: expected ms to a playable stream for this title. What has been learned
   * (speed / success rate) once there is any, the manifest's prior until then; minus a head start when
   * the manifest says the provider suits the title, and the remote-config bias.
   */
  private plannedMs(e: StreamExtractor, title: { type: 'movie' | 'tv'; language?: string }): number {
    const base = this.stats.measured(e.id) ? this.stats.expectedMs(e.id) : priorMs(e);
    return base - (strongFor(e, title) ? PRIMARY_BIAS_MS : 0) - (getProviderOverride(e.id)?.bias ?? 0);
  }

  /**
   * Every checked direct stream for the title, best first (see planner.ts for who runs when and
   * race.ts for when the lookup ends). Embed pages are never returned: they are sniffed, or handed to
   * `onEmbed` to be saved.
   */
  async resolveAllStreams(params: RaceParams & { fresh?: boolean; exclude?: string[] }): Promise<ExtractedStream[]> {
    const plan = planRace(this.getAllExtractors(), params, {
      plannedMs: e => this.plannedMs(e, params),
      admit: e => this.stats.canAdmit(e.id)
    });
    const election = this.election(params);
    let runtimeTimer: ReturnType<typeof setTimeout> | undefined;
    let finishRuntime: (() => void) | undefined;
    const runtime: Promise<number | undefined> = params.type === 'movie'
      ? new Promise<number | undefined>(resolve => {
          let settled = false;
          const done = (val: number | undefined) => {
            if (settled) return;
            settled = true;
            if (runtimeTimer !== undefined) { clearTimeout(runtimeTimer); runtimeTimer = undefined; }
            resolve(val);
          };
          finishRuntime = () => done(undefined);
          runtimeTimer = setTimeout(() => done(undefined), RUNTIME_WAIT_MS);
          void this.runtimeLookup(params.id).then(done, () => done(undefined));
        })
      : Promise.resolve(undefined);
    let found: ExtractedStream[];
    try {
      found = await new Race(plan, params, {
        check: (stream, signal) => this.checkStream(stream, runtime, params, signal),
        sniff: (embed, signal, background) => this.sniffWithTimeout(embed, RACE_LIMITS.sniffTimeoutMs, signal, background),
        recordResult: (id, ok, ms) => this.recordResult(id, ok, ms),
        expectedMs: id => this.stats.expectedMs(id),
        hedgeDelayMs: id => this.stats.hedgeDelayMs(id),
        acquireProbe: id => this.stats.acquireProbe(id),
        releaseProbe: id => this.stats.releaseProbe(id),
        state: id => this.stats.state(id)
      }).run();
    } finally {
      finishRuntime?.();
      this.stats.flush();
    }

    const sorted = [...found].sort((x, y) => {
      if (params.preferredServerId) {
        const px = x.serverId === params.preferredServerId ? 0 : 1;
        const py = y.serverId === params.preferredServerId ? 0 : 1;
        if (px !== py) return px - py;
      }
      return compareStreams(x, y, election);
    });
    // Theatre prints are dropped here, so they are not even kept as failover alternates.
    return filterBestPrintStreams(sorted);
  }

  /** Turns a saved embed page into a direct stream with the native sniffer, or null. */
  sniffEmbed(embed: ExtractedStream, ms = RACE_LIMITS.sniffTimeoutMs): Promise<ExtractedStream | null> {
    return this.sniffWithTimeout(embed, ms);
  }

  private async sniffWithTimeout(embed: ExtractedStream, ms: number, signal?: AbortSignal, background?: boolean): Promise<ExtractedStream | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stream = await Promise.race([
        (async () => this.sniffer(embed, signal, background, ms))(),
        new Promise<null>(r => { timer = setTimeout(() => r(null), ms); })
      ]);
      return stream && stream.url ? stream : null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async resolveBestStream(params: {
    id: number;
    type: 'movie' | 'tv';
    season?: number;
    episode?: number;
    title?: string;
    language?: string;
    languageMode?: string;
    preferredServerId?: string;
  }, precomputed?: ExtractedStream[]): Promise<ExtractedStream | null> {
    const directStreams = (precomputed ?? await this.resolveAllStreams(params))
      .filter(s => !s.isFallbackEmbed)
      .map(normalizeLanguages);
    // Theatrical prints are neither played nor offered as a language.
    const all = filterBestPrintStreams(directStreams);
    if (all.length === 0) return null;

    if (params.preferredServerId) {
      const preferred = all.find(s => s.serverId === params.preferredServerId);
      if (preferred) return preferred;
    }

    return elect(all, this.election(params));
  }
}

export const extractorRegistry = new ExtractorRegistry();
