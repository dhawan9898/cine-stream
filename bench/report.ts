// report.ts - The benchmark's Markdown report, built from its rows (pure: tested offline).
import type { BenchRow, Outcome, TitleSet } from './types.ts';

const LANGS: Record<string, string> = {
  te: 'Telugu', ta: 'Tamil', hi: 'Hindi', ml: 'Malayalam', kn: 'Kannada', bn: 'Bengali', mr: 'Marathi', pa: 'Punjabi',
  en: 'English', ko: 'Korean', ja: 'Japanese', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', zh: 'Chinese', da: 'Danish', tr: 'Turkish'
};

export function percentile(values: number[], p: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '–');
const secs = (ms: number | undefined) => (ms === undefined ? '–' : `${(ms / 1000).toFixed(1)}s`);

/** A "usable" answer: a direct stream that loaded (or was not checked), or an embed the sniffer turned into one. */
export function usable(r: BenchRow): boolean {
  if (r.outcome === 'direct') return r.stream?.playable !== false;
  return r.outcome === 'embed' && r.sniff?.outcome === 'direct';
}

export interface ProviderSummary {
  provider: string;
  tried: number;
  outcomes: Record<Outcome, number>;
  usable: number;
  usableBySet: Record<TitleSet, [number, number]>;
  usableByType: Record<'movie' | 'tv', [number, number]>;
  medianMs?: number;
  p90Ms?: number;
  formats: Record<string, number>;
  medianHeight?: number;
  withQualities: number;
  withAudios: number;
  withSubtitles: number;
  sniffed: number;
  sniffHits: number;
  languages: Record<string, number>;
  hosts: Record<string, number>;
  errors: Record<string, number>;
}

function bump(m: Record<string, number>, k: string | undefined) {
  if (k) m[k] = (m[k] ?? 0) + 1;
}

export function summarize(rows: BenchRow[]): ProviderSummary[] {
  const providers = [...new Set(rows.map(r => r.provider))];
  return providers.map(provider => {
    const mine = rows.filter(r => r.provider === provider);
    const ok = mine.filter(usable);
    const directs = mine.filter(r => r.outcome === 'direct' && r.stream);
    const s: ProviderSummary = {
      provider,
      tried: mine.length,
      outcomes: { direct: 0, embed: 0, none: 0, blocked: 0, error: 0, timeout: 0 },
      usable: ok.length,
      usableBySet: { regional: [0, 0], world: [0, 0] },
      usableByType: { movie: [0, 0], tv: [0, 0] },
      medianMs: percentile(ok.map(r => r.ms + (r.outcome === 'embed' ? r.sniff?.ms ?? 0 : 0)), 50),
      p90Ms: percentile(ok.map(r => r.ms + (r.outcome === 'embed' ? r.sniff?.ms ?? 0 : 0)), 90),
      formats: {},
      medianHeight: percentile(directs.map(r => r.stream!.height ?? 0).filter(Boolean), 50),
      withQualities: directs.filter(r => r.stream!.qualities > 1).length,
      withAudios: directs.filter(r => r.stream!.audios.length > 0 || r.stream!.languages.length > 1).length,
      withSubtitles: directs.filter(r => r.stream!.subtitles.length > 0).length,
      sniffed: mine.filter(r => r.sniff).length,
      sniffHits: mine.filter(r => r.sniff?.outcome === 'direct').length,
      languages: {},
      hosts: {},
      errors: {}
    };
    for (const r of mine) {
      s.outcomes[r.outcome]++;
      s.usableBySet[r.set][1]++;
      s.usableByType[r.type][1]++;
      if (usable(r)) { s.usableBySet[r.set][0]++; s.usableByType[r.type][0]++; }
      if (r.stream) {
        bump(s.formats, r.stream.format);
        bump(s.hosts, r.stream.host);
        for (const l of new Set([...r.stream.languages, ...r.stream.audios])) bump(s.languages, l);
      }
      if (r.error) bump(s.errors, r.error.replace(/\d{3,}/g, 'N').slice(0, 80));
    }
    return s;
  }).sort((a, b) => b.usable - a.usable || (a.medianMs ?? Infinity) - (b.medianMs ?? Infinity));
}

const top = (m: Record<string, number>, n = 3) =>
  Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} (${v})`).join(', ') || '–';

export function buildReport(rows: BenchRow[], meta: { startedAt: string; durationMs: number; titles: number; unresolved: string[]; sniff: boolean }): string {
  const sums = summarize(rows);
  const out: string[] = [];
  out.push('# Provider benchmark', '');
  out.push(`${meta.startedAt} · ${meta.titles} titles × ${sums.length} providers = ${rows.length} lookups · ${secs(meta.durationMs)} · sniff ${meta.sniff ? 'on' : 'off'}`, '');
  out.push('"Usable" is a direct stream whose playlist loaded, or (with sniff on) an embed page that a headless browser turned into a stream. Only a sample of embed pages is sniffed (the Sniffed column), so for embed providers the usable rate is a floor. Times are for usable answers only.', '');

  out.push('## Providers', '');
  out.push('| Provider | Usable | Regional | World | Movies | Series | Median | p90 | Direct | Embed only | Sniffed (gave a stream) | None | Blocked | Error | Timeout |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const s of sums) {
    const [rg, rt] = s.usableBySet.regional; const [wg, wt] = s.usableBySet.world;
    const [mg, mt] = s.usableByType.movie; const [tg, tt] = s.usableByType.tv;
    out.push(`| ${s.provider} | ${pct(s.usable, s.tried)} | ${pct(rg, rt)} | ${pct(wg, wt)} | ${pct(mg, mt)} | ${pct(tg, tt)} | ${secs(s.medianMs)} | ${secs(s.p90Ms)} | ${s.outcomes.direct} | ${s.outcomes.embed} | ${s.sniffed ? `${s.sniffHits}/${s.sniffed}` : '–'} | ${s.outcomes.none} | ${s.outcomes.blocked} | ${s.outcomes.error} | ${s.outcomes.timeout} |`);
  }
  out.push('');

  out.push('## What the streams carry', '');
  out.push('| Provider | Formats | Median height | Several qualities | Several audio languages | Subtitles | Audio languages seen | Stream hosts |');
  out.push('|---|---|---|---|---|---|---|---|');
  for (const s of sums) {
    const d = s.outcomes.direct;
    out.push(`| ${s.provider} | ${top(s.formats)} | ${s.medianHeight ? `${s.medianHeight}p` : '–'} | ${pct(s.withQualities, d)} | ${pct(s.withAudios, d)} | ${pct(s.withSubtitles, d)} | ${top(s.languages, 5)} | ${top(s.hosts, 2)} |`);
  }
  out.push('');

  const langs = [...new Set(rows.map(r => r.language))].sort((a, b) => rows.filter(r => r.language === b).length - rows.filter(r => r.language === a).length);
  out.push('## Usable by original language', '');
  out.push(`| Provider | ${langs.map(l => LANGS[l] ?? l).join(' | ')} |`);
  out.push(`|---|${langs.map(() => '---').join('|')}|`);
  for (const s of sums) {
    const cells = langs.map(l => {
      const mine = rows.filter(r => r.provider === s.provider && r.language === l);
      return pct(mine.filter(usable).length, mine.length);
    });
    out.push(`| ${s.provider} | ${cells.join(' | ')} |`);
  }
  out.push('');

  out.push('## Coverage', '');
  const titles = [...new Map(rows.map(r => [`${r.set}|${r.tmdbId}|${r.type}`, r])).values()];
  const covered = (t: BenchRow) => rows.some(r => r.tmdbId === t.tmdbId && r.type === t.type && usable(r));
  for (const set of ['regional', 'world'] as const) {
    const mine = titles.filter(t => t.set === set);
    const missing = mine.filter(t => !covered(t));
    out.push(`**${set === 'regional' ? 'Indian regional' : 'World'}:** ${pct(mine.length - missing.length, mine.length)} of ${mine.length} titles have at least one usable stream.`);
    if (missing.length) out.push('', `<details><summary>${missing.length} with none</summary>`, '', missing.map(t => `${t.title} (${t.year}, ${t.type}, ${t.language})`).join(' · '), '', '</details>');
    out.push('');
  }
  if (meta.unresolved.length) out.push(`TMDB could not find ${meta.unresolved.length} list entries: ${meta.unresolved.join(' · ')}`, '');

  out.push('## Most common failures', '');
  for (const s of sums) {
    if (Object.keys(s.errors).length) out.push(`- **${s.provider}:** ${top(s.errors, 3)}`);
  }
  out.push('');
  return out.join('\n');
}
