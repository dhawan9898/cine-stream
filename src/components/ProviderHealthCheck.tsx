// ProviderHealthCheck.tsx - Settings > Sources > Provider Health Check. Type a title, pick it, and
// every provider is asked for it on this phone: which ones work, the qualities and audio languages
// each stream offers, and how fast each server sends the video (see providers/service/healthCheck.ts).
import React, { useEffect, useRef, useState } from 'react';
import { Search, Play, Square, Copy, Share2 } from 'lucide-react';
import { searchMedia, getMediaDetails, getPosterUrl, type MediaItem } from '../services/tmdb.ts';
import {
  runHealthCheck, formatHealthReport, sortReports, SPEED_LABELS, VERDICT_LABELS,
  type HealthCheckTitle, type ProviderReport, type ProviderVerdict, type SpeedRating
} from '../providers/index.ts';
import { hapticLight, hapticSelection } from '../services/hapticsService.ts';

const VERDICT_COLOR: Record<ProviderVerdict, string> = {
  checking: 'var(--text-muted)',
  working: 'var(--ok, #34c759)',
  'embed-only': 'var(--accent-amber, #f59e0b)',
  'no-stream': 'var(--accent-danger, #fb7185)',
  blocked: 'var(--accent-amber, #f59e0b)',
  timeout: 'var(--accent-danger, #fb7185)',
  error: 'var(--accent-danger, #fb7185)',
  off: 'var(--text-muted)'
};
const SPEED_COLOR: Record<SpeedRating, string> = {
  excellent: 'var(--ok, #34c759)', good: 'var(--ok, #34c759)', fair: 'var(--accent-amber, #f59e0b)', slow: 'var(--accent-danger, #fb7185)', unknown: 'var(--text-muted)'
};

const inputStyle: React.CSSProperties = {
  width: '100%', padding: '10px 12px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)',
  background: 'var(--bg-elevated, rgba(255,255,255,0.06))', color: 'var(--text-primary)', fontSize: '14px'
};
const muted: React.CSSProperties = { fontSize: '12px', color: 'var(--text-muted)', lineHeight: 1.4 };
const chip: React.CSSProperties = {
  display: 'inline-block', padding: '2px 8px', borderRadius: 'var(--radius-full)', fontSize: '11px', fontWeight: 600,
  background: 'var(--bg-surface, rgba(255,255,255,0.06))', color: 'var(--text-secondary)', marginRight: '4px', marginTop: '4px'
};

const year = (m: MediaItem) => (m.releaseDate ? m.releaseDate.slice(0, 4) : '');

export const ProviderHealthCheck: React.FC = () => {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MediaItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [picked, setPicked] = useState<MediaItem | null>(null);
  const [season, setSeason] = useState('1');
  const [episode, setEpisode] = useState('1');
  const [reports, setReports] = useState<ProviderReport[] | null>(null);
  const [checked, setChecked] = useState(0);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');
  const [title, setTitle] = useState<HealthCheckTitle | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);

  const search = async () => {
    const q = query.trim();
    if (!q) return;
    hapticLight();
    setSearching(true); setMessage(''); setPicked(null);
    try {
      const found = await searchMedia(q);
      setResults(found.slice(0, 6));
      if (!found.length) setMessage('No title found by that name.');
    } catch {
      setResults([]); setMessage('Search failed. Check the connection and try again.');
    } finally {
      setSearching(false);
    }
  };

  const run = async () => {
    if (!picked) return;
    hapticLight();
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setRunning(true); setReports(null); setChecked(0); setMessage('');
    const details = await getMediaDetails(picked.id, picked.mediaType).catch(() => null);
    const t: HealthCheckTitle = {
      id: picked.id,
      type: picked.mediaType,
      title: picked.title,
      originalTitle: picked.originalTitle,
      year: Number(year(picked)) || undefined,
      language: picked.language,
      runtime: details?.runtime && details.runtime > 0 ? details.runtime : undefined,
      ...(picked.mediaType === 'tv' ? { season: Math.max(1, Number(season) || 1), episode: Math.max(1, Number(episode) || 1) } : {})
    };
    setTitle(t);
    try {
      const final = await runHealthCheck(t, { signal: ac.signal, onProgress: (r, done) => { if (!ac.signal.aborted) { setReports(sortReports(r)); setChecked(done); } } });
      if (!ac.signal.aborted) setReports(final);
    } finally {
      if (abort.current === ac) { setRunning(false); abort.current = null; }
    }
  };

  const stop = () => { hapticLight(); abort.current?.abort(); abort.current = null; setRunning(false); setMessage('Stopped.'); };

  const reportText = () => (title && reports ? formatHealthReport(title, reports) : '');
  const copy = () => { navigator.clipboard?.writeText(reportText()).then(() => setMessage('Report copied.')).catch(() => setMessage('Could not copy.')); };
  const share = () => { navigator.share?.({ title: 'CineStream provider health', text: reportText() }).catch(() => {}); };

  const total = reports?.filter(r => r.verdict !== 'off').length ?? 0;
  const working = reports?.filter(r => r.verdict === 'working').length ?? 0;

  return (
    <div style={{ padding: '0 16px 16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <p style={muted}>Asks every provider for one title on this phone and network, then opens each stream to read its qualities and audio languages and to time its server.</p>
      <form onSubmit={e => { e.preventDefault(); void search(); }} style={{ display: 'flex', gap: '8px' }}>
        <input type="search" enterKeyHint="search" placeholder="Movie or show name" value={query} onChange={e => setQuery(e.target.value)} style={inputStyle} disabled={running} />
        <button type="submit" disabled={searching || running || !query.trim()} className="interactive seg-pill" style={{ flex: '0 0 auto', padding: '8px 14px' }} aria-label="Search">
          <Search size={16} />
        </button>
      </form>

      {results && !running && !reports && results.map(m => (
        <button
          key={`${m.mediaType}-${m.id}`}
          onClick={() => { hapticSelection(); setPicked(m); }}
          className="interactive"
          style={{
            display: 'flex', alignItems: 'center', gap: '10px', textAlign: 'left', padding: '6px', borderRadius: 'var(--radius-sm)',
            border: `1px solid ${picked?.id === m.id && picked.mediaType === m.mediaType ? 'var(--accent-primary)' : 'var(--border-subtle)'}`, background: 'transparent', color: 'inherit'
          }}
        >
          {m.poster ? <img src={getPosterUrl(m.poster, 'w200')} alt="" width={34} height={51} style={{ borderRadius: '4px', objectFit: 'cover', flexShrink: 0 }} /> : <span style={{ width: 34, height: 51 }} />}
          <span style={{ minWidth: 0 }}>
            <span style={{ display: 'block', fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)' }}>{m.title}</span>
            <span style={muted}>{m.mediaType === 'tv' ? 'Series' : 'Movie'}{year(m) ? ` · ${year(m)}` : ''}{m.language ? ` · ${m.language.toUpperCase()}` : ''}</span>
          </span>
        </button>
      ))}

      {picked && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {picked.mediaType === 'tv' && !running && (
            <>
              <label style={muted}>Season <input type="number" min={1} inputMode="numeric" value={season} onChange={e => setSeason(e.target.value)} style={{ ...inputStyle, width: '64px', padding: '6px 8px' }} /></label>
              <label style={muted}>Episode <input type="number" min={1} inputMode="numeric" value={episode} onChange={e => setEpisode(e.target.value)} style={{ ...inputStyle, width: '64px', padding: '6px 8px' }} /></label>
            </>
          )}
          {running ? (
            <button onClick={stop} className="interactive seg-pill" style={{ padding: '8px 16px', display: 'inline-flex', gap: '6px', alignItems: 'center' }}><Square size={14} /> Stop</button>
          ) : (
            <button onClick={() => void run()} className="interactive seg-pill active" style={{ padding: '8px 16px', display: 'inline-flex', gap: '6px', alignItems: 'center' }}><Play size={14} /> {reports ? 'Run again' : 'Run health check'}</button>
          )}
          {reports && !running && (
            <button onClick={() => { setReports(null); setTitle(null); }} className="interactive seg-pill" style={{ padding: '8px 14px' }}>Pick another title</button>
          )}
        </div>
      )}

      {reports && (
        <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
          {running ? `Checking ${picked?.title}… ${checked} of ${total} providers done` : `${working} of ${total} providers working for ${title?.title}${title?.type === 'tv' ? ` S${title.season}E${title.episode}` : ''}`}
        </div>
      )}

      {reports?.map(r => (
        <div key={r.id} style={{ padding: '10px 0', borderTop: '1px solid var(--border-subtle)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span aria-hidden="true" style={{ width: '9px', height: '9px', borderRadius: '50%', background: VERDICT_COLOR[r.verdict], flexShrink: 0 }} />
            <span style={{ flex: 1, minWidth: 0, fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)' }}>{r.name}</span>
            <span style={{ fontSize: '12px', color: VERDICT_COLOR[r.verdict], whiteSpace: 'nowrap' }}>
              {VERDICT_LABELS[r.verdict]}{r.lookupMs !== undefined ? ` · ${(r.lookupMs / 1000).toFixed(1)}s` : ''}
            </span>
          </div>
          {r.error && <div style={{ ...muted, marginLeft: '17px' }}>{r.error}</div>}
          {r.streams.map((s, i) => (
            <div key={i} style={{ marginLeft: '17px', marginTop: '6px' }}>
              <div style={{ fontSize: '12px', color: 'var(--text-primary)' }}>
                {s.server} <span style={muted}>· {s.kind === 'embed' ? 'player page' : `${s.format.toUpperCase()}${s.kind === 'sniffed' ? ' from player page' : ''}`}</span>
                {s.kind !== 'embed' && (
                  <span style={{ color: SPEED_COLOR[s.speed] }}>
                    {' · '}{SPEED_LABELS[s.speed]}{s.downloadMbps ? ` ${s.downloadMbps} Mbps` : ''}{s.bitrateMbps ? ` (needs ${s.bitrateMbps})` : ''}
                  </span>
                )}
                {s.responseMs !== undefined && <span style={muted}> · responds in {s.responseMs} ms</span>}
              </div>
              <div>
                {s.qualities.map(q => <span key={q} style={chip}>{q}</span>)}
                {s.audios.map(a => <span key={a} style={{ ...chip, color: 'var(--accent-primary)' }}>🔊 {a}</span>)}
                {s.subtitles.length > 0 && <span style={chip}>CC {s.subtitles.length}</span>}
                {s.wrongTitle && <span style={{ ...chip, color: 'var(--accent-danger, #fb7185)' }}>Wrong title ({Math.round(s.minutes ?? 0)} min)</span>}
              </div>
              {s.note && <div style={muted}>{s.note}</div>}
            </div>
          ))}
        </div>
      ))}

      {reports && !running && (
        <div style={{ display: 'flex', gap: '8px' }}>
          <button onClick={copy} className="interactive glass-pill" style={{ padding: '7px 14px', borderRadius: 'var(--radius-full)', fontSize: '12px', fontWeight: 700, color: 'var(--text-secondary)', display: 'inline-flex', gap: '6px', alignItems: 'center' }}><Copy size={13} /> Copy report</button>
          {typeof navigator !== 'undefined' && 'share' in navigator && (
            <button onClick={share} className="interactive glass-pill" style={{ padding: '7px 14px', borderRadius: 'var(--radius-full)', fontSize: '12px', fontWeight: 700, color: 'var(--text-secondary)', display: 'inline-flex', gap: '6px', alignItems: 'center' }}><Share2 size={13} /> Share</button>
          )}
        </div>
      )}
      {message && <p style={muted}>{message}</p>}
    </div>
  );
};
