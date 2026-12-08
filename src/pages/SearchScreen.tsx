// SearchScreen.tsx - Netflix-style search: Top Searches while the box is
// empty, a poster grid of live results once you type.
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Search as SearchIcon, X, Loader2, Play } from 'lucide-react';
import { SearchChips } from 'streamkit/ui/SearchChips.tsx';
import { addRecentSearch, clearRecentSearches, getRecentSearches } from 'streamkit/core/recentSearches.ts';
import { getTrending, searchMedia, catalogErrorText, hasTmdbKey, type MediaItem, type MediaType, imageSrcSet } from '../providers/cineHypeCore.ts';
import { FadeImage } from 'streamkit/ui/FadeImage.tsx';
import { ErrorState } from 'streamkit/ui/ErrorState.tsx';
import { PosterCard } from '../components/PosterCard.tsx';
import { hapticLight, hapticMedium, hapticSelection } from '../services/hapticsService.ts';

const RECENT_KEY = 'cinestream_recent_searches';

interface SearchScreenProps {
  // True while this tab is the visible one (tabs stay mounted when hidden).
  active: boolean;
  onBack: () => void;
  onSelectMedia: (item: MediaItem) => void;
}

export const SearchScreen: React.FC<SearchScreenProps> = ({ active, onBack, onSelectMedia }) => {
  const [query, setQuery] = useState('');
  // The viewer's own recent searches (kept on the device), remembered when a result is opened or
  // Search is pressed; shown as chips under the search bar, as in AniStream and MangaPill.
  const [recent, setRecent] = useState<string[]>(() => getRecentSearches(RECENT_KEY));
  const remember = (text: string) => { if (text.trim()) setRecent(addRecentSearch(RECENT_KEY, text)); };
  const [debounced, setDebounced] = useState('');
  const [results, setResults] = useState<MediaItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState<'all' | MediaType>('all');
  const [topSearches, setTopSearches] = useState<MediaItem[]>([]);
  // 'failed' replaces the skeletons with a retry; opening the tab again also retries.
  const [topStatus, setTopStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [topAttempt, setTopAttempt] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (active) inputRef.current?.focus();
  }, [active]);

  useEffect(() => {
    // Loads on mount (so the list is ready when the tab opens); after a failure, opening the tab retries.
    if (topStatus === 'ready' || (!active && topStatus === 'failed')) return;
    let cancelled = false;
    setTopStatus('loading');
    getTrending('all', 'week')
      .then(list => { if (!cancelled) { setTopSearches(list.slice(0, 12)); setTopStatus('ready'); } })
      .catch(() => { if (!cancelled) setTopStatus('failed'); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- topStatus is the guard, not a trigger
  }, [active, topAttempt]);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 320);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    if (!debounced) { setResults([]); setLoading(false); setError(false); return; }
    let cancelled = false;
    setLoading(true);
    setError(false);
    searchMedia(debounced)
      .then(items => { if (!cancelled) setResults(items); })
      .catch(() => { if (!cancelled) setError(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [debounced, attempt]);

  const shown = filter === 'all' ? results : results.filter(r => r.mediaType === filter);
  const typing = query.trim() !== debounced;

  return (
    <div className="screen-scroll search-screen">
      <div className="search-bar">
        <button
          onClick={() => { hapticLight(); onBack(); }}
          className="interactive glass-pill search-back"
          aria-label="Back"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="glass-panel search-field">
          <SearchIcon size={18} color="var(--text-muted)" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Search for a show, movie, genre…"
            aria-label="Search movies and shows"
            enterKeyHint="search"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') remember(query); }}
            className="search-input"
          />
          {query && (
            <button onClick={() => setQuery('')} className="interactive search-clear" aria-label="Clear search">
              <X size={18} />
            </button>
          )}
        </div>
      </div>

      {!query && (
        <SearchChips
          recent={recent}
          onPick={text => { hapticSelection(); setQuery(text); }}
          onClearRecent={() => { hapticSelection(); clearRecentSearches(RECENT_KEY); setRecent([]); }}
        />
      )}

      {query && !loading && !error && results.length > 0 && (
        <div style={{ padding: '14px 20px 12px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
          <div role="group" aria-label="Filter results" style={{ display: 'flex', gap: '8px' }}>
            {([['all', 'All'], ['movie', 'Movies'], ['tv', 'TV']] as const).map(([id, label]) => (
              <button
                key={id}
                onClick={() => { hapticSelection(); setFilter(id); }}
                aria-pressed={filter === id}
                className={`interactive glass-pill chip ${filter === id ? 'active' : ''}`}
                style={{ padding: '5px 12px', borderRadius: 'var(--radius-full)', color: filter === id ? undefined : 'var(--text-secondary)', fontSize: '12px', fontWeight: 700 }}
              >
                {label}
              </button>
            ))}
          </div>
          <span role="status" aria-live="polite" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{shown.length} {shown.length === 1 ? 'result' : 'results'}</span>
        </div>
      )}

      {loading || (query && typing) ? (
        <div role="status" aria-live="polite" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '60px 0', gap: '10px', color: 'var(--text-secondary)' }}>
          <Loader2 size={24} className="animate-spin" />
          <span style={{ fontSize: '14px' }}>Searching…</span>
        </div>
      ) : !query ? (
        <div style={{ padding: '18px 20px 0 20px' }}>
          <h2 style={{ fontSize: '19px', fontWeight: 800, color: 'var(--text-primary)', marginBottom: '12px' }}>Top Searches</h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {topSearches.length === 0 && topStatus === 'loading' && Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="skeleton" style={{ height: '68px', borderRadius: 'var(--radius-md)' }} />
            ))}
            {topSearches.length === 0 && topStatus === 'failed' && (
              <ErrorState compact message={catalogErrorText("Top searches couldn't load. Check your connection.")} onRetry={hasTmdbKey() ? () => setTopAttempt(a => a + 1) : undefined} />
            )}
            {topSearches.map(media => (
              <button
                key={`${media.mediaType}-${media.id}`}
                onClick={() => { hapticMedium(); remember(query); onSelectMedia(media); }}
                className="interactive top-search-row"
              >
                <div className="top-search-thumb">
                  <FadeImage {...imageSrcSet(media.backdrop || media.poster, '120px')} alt="" loading="lazy" />
                </div>
                <span className="top-search-title">{media.title}</span>
                <span className="top-search-play">
                  <Play size={14} fill="#fff" color="#fff" />
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : error ? (
        <div className="search-empty">
          <p className="search-empty-title">{hasTmdbKey() ? "Couldn't reach the server" : 'Search is unavailable'}</p>
          <p className="search-empty-text search-empty-text-gap">{catalogErrorText('Check your connection and try again.')}</p>
          {hasTmdbKey() && <button onClick={() => setAttempt(n => n + 1)} className="interactive glass-pill chip active" style={{ padding: '10px 22px', borderRadius: 'var(--radius-full)', fontSize: '13px', fontWeight: 700 }}>
            Retry
          </button>}
        </div>
      ) : shown.length === 0 ? (
        <div className="search-empty search-empty-wide" role="status">
          <p className="search-empty-title">No results for "{query}"</p>
          <p className="search-empty-text">Try searching for another title, actor or genre.</p>
        </div>
      ) : (
        <div style={{ padding: '0 16px' }}>
          <h2 style={{ fontSize: '19px', fontWeight: 800, color: 'var(--text-primary)', margin: '0 4px 12px 4px' }}>Movies &amp; TV</h2>
          <div className="grid-collection">
            {shown.map(media => (
              <PosterCard key={`${media.mediaType}-${media.id}`} media={media} onSelect={onSelectMedia} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
