// SearchScreen.tsx - Netflix-style search: Top Searches while the box is
// empty, a poster grid of live results once you type.
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Search as SearchIcon, X, Loader2 } from 'lucide-react';
import { SearchChips } from 'streamkit/ui/SearchChips.tsx';
import { addRecentSearch, clearRecentSearches, getRecentSearches } from 'streamkit/core/recentSearches.ts';
import { getTrending, searchCatalog, inTheatricalWindow, type Person, catalogErrorText, hasTmdbKey, type MediaItem, type MediaType, imageSrcSet } from '../services/tmdb.ts';
import { FadeImage } from 'streamkit/ui/FadeImage.tsx';
import { ErrorState } from 'streamkit/ui/ErrorState.tsx';
import { shortDate } from '../services/following.ts';
import { PosterCard } from '../components/PosterCard.tsx';
import { hapticLight, hapticMedium, hapticSelection } from '../services/hapticsService.ts';

const RECENT_KEY = 'cinestream_recent_searches';

interface SearchScreenProps {
  // True while this tab is the visible one (tabs stay mounted when hidden).
  active: boolean;
  onBack: () => void;
  onSelectMedia: (item: MediaItem) => void;
  onOpenPerson: (person: Person) => void;
}

export const SearchScreen: React.FC<SearchScreenProps> = ({ active, onBack, onSelectMedia, onOpenPerson }) => {
  const [query, setQuery] = useState('');
  // The viewer's own recent searches (kept on the device), remembered when a result is opened or
  // Search is pressed; shown as chips under the search bar, as in AniStream and MangaPill.
  const [recent, setRecent] = useState<string[]>(() => getRecentSearches(RECENT_KEY));
  const remember = (text: string) => { if (text.trim()) setRecent(addRecentSearch(RECENT_KEY, text)); };
  const [debounced, setDebounced] = useState('');
  const [results, setResults] = useState<MediaItem[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  // Further pages: which one is shown, whether there are more, and whether the next one failed.
  const [paging, setPaging] = useState({ page: 1, more: false, loading: false, failed: false });
  // The words the shown results belong to, so a late page is not added to another search.
  const shownFor = useRef('');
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
    shownFor.current = debounced;
    // A filter left from the last search could hide everything in this one.
    setFilter('all');
    setPaging({ page: 1, more: false, loading: false, failed: false });
    if (!debounced) { setResults([]); setPeople([]); setLoading(false); setError(false); return; }
    let cancelled = false;
    setLoading(true);
    setError(false);
    searchCatalog(debounced)
      .then(found => {
        if (cancelled) return;
        setResults(found.titles);
        setPeople(found.people);
        setPaging({ page: 1, more: found.more, loading: false, failed: false });
      })
      .catch(() => { if (!cancelled) setError(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [debounced, attempt]);

  const loadMore = () => {
    if (!paging.more || paging.loading || loading) return;
    const words = shownFor.current;
    const page = paging.page + 1;
    setPaging(p => ({ ...p, loading: true, failed: false }));
    searchCatalog(words, page)
      .then(found => {
        if (shownFor.current !== words) return;
        setResults(prev => {
          const seen = new Set(prev.map(m => `${m.mediaType}-${m.id}`));
          return [...prev, ...found.titles.filter(m => !seen.has(`${m.mediaType}-${m.id}`))];
        });
        setPeople(prev => [...prev, ...found.people.filter(p => !prev.some(x => x.id === p.id))]);
        setPaging({ page, more: found.more, loading: false, failed: false });
      })
      .catch(() => { if (shownFor.current === words) setPaging(p => ({ ...p, loading: false, failed: true })); });
  };

  // Near the end of the results, or a page too short to scroll: fetch the next one.
  const screenRef = useRef<HTMLDivElement | null>(null);
  const nearEnd = () => {
    // While new words are being typed, the old search has nothing more to fetch.
    if (query.trim() !== debounced) return;
    const el = screenRef.current;
    if (el && el.clientHeight > 0 && !paging.failed && el.scrollHeight - el.scrollTop - el.clientHeight < 600) loadMore();
  };
  useEffect(() => { if (active) nearEnd(); });

  const shown = filter === 'all' ? results : results.filter(r => r.mediaType === filter);
  const typing = query.trim() !== debounced;

  return (
    <div className="screen-scroll search-screen" ref={screenRef} onScroll={nearEnd}>
      <div className="screen-bar">
        <button
          onClick={() => { hapticLight(); onBack(); }}
          className="interactive btn-ghost round"
          aria-label="Back"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="search-field">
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
          <h2 className="section-title">Top Searches</h2>
          {topSearches.length === 0 && topStatus === 'failed' && (
            <ErrorState compact message={catalogErrorText("Top searches couldn't load. Check your connection.")} onRetry={hasTmdbKey() ? () => setTopAttempt(a => a + 1) : undefined} />
          )}
          <div className="art-grid">
            {topSearches.length === 0 && topStatus === 'loading' && Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="skeleton art-tile" />
            ))}
            {topSearches.map((media, i) => (
              <button key={`${media.mediaType}-${media.id}`} onClick={() => { hapticMedium(); remember(query); onSelectMedia(media); }} className="interactive art-tile">
                <FadeImage {...imageSrcSet(media.backdrop || media.poster, i === 0 ? '(max-width: 600px) 90vw, 330px' : '180px')} alt="" loading="lazy" />
                <span>{media.title}</span>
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
      ) : shown.length === 0 && people.length === 0 && !paging.more ? (
        <div className="search-empty search-empty-wide" role="status">
          <p className="search-empty-title">No results for "{query}"</p>
          <p className="search-empty-text">Try searching for another title, actor or genre.</p>
        </div>
      ) : (
        <div style={{ padding: '0 20px' }}>
          {people.length > 0 && filter === 'all' && (
            <>
              <h2 className="section-title">People</h2>
              <div className="rail people-rail">
                {people.map(p => (
                  <button key={p.id} type="button" className="interactive person" onClick={() => { hapticMedium(); remember(query); onOpenPerson(p); }}>
                    <FadeImage src={p.photo} alt="" loading="lazy" />
                    <span>{p.name}<small>{p.knownFor}</small></span>
                  </button>
                ))}
              </div>
            </>
          )}
          {shown.length > 0 && <h2 className="section-title">Movies &amp; TV</h2>}
          <div className="grid-collection">
            {shown.map(media => (
              <PosterCard key={`${media.mediaType}-${media.id}`} media={media} onSelect={onSelectMedia}
                badge={inTheatricalWindow(media) ? `In cinemas · ${shortDate(media.releaseDate)}` : undefined} />
            ))}
          </div>
          {paging.loading && (
            <div role="status" aria-label="Loading more" style={{ display: 'flex', justifyContent: 'center', padding: '20px', color: 'var(--text-secondary)' }}>
              <Loader2 size={22} className="animate-spin" aria-hidden="true" />
            </div>
          )}
          {paging.failed && <ErrorState compact message="Couldn't load more results. Check your connection." onRetry={loadMore} />}
        </div>
      )}
    </div>
  );
};
