// BrowseScreen.tsx - Browse one list (a genre, a language, or a Home rail): a poster grid
// with a genre chip bar and a single Sort control.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpDown, ChevronDown, Loader2 } from 'lucide-react';
import { discoverMedia, catalogErrorText, type MediaItem } from '../services/tmdb.ts';
import { SORT_OPTIONS, type BrowseSource, type SortBy } from '../services/browseSources.ts';
import {
  GENRES,
  categorySupports,
  getCategory,
  type TypeFilter
} from '../services/categories.ts';
import { PosterCard } from '../components/PosterCard.tsx';
import { ErrorState } from 'streamkit/ui/ErrorState.tsx';
import { CategoryPicker } from 'streamkit/ui/CategoryPicker.tsx';
import { hapticLight, hapticSelection } from '../services/hapticsService.ts';

/** A mixed page of films and shows. One side failing is left out; both failing is an error. */
async function bothTypes(movies: Promise<MediaItem[]>, shows: Promise<MediaItem[]>): Promise<MediaItem[]> {
  const [m, t] = await Promise.allSettled([movies, shows]);
  if (m.status === 'rejected' && t.status === 'rejected') throw m.reason;
  return interleaveMedia(m.status === 'fulfilled' ? m.value : [], t.status === 'fulfilled' ? t.value : []);
}

interface BrowseScreenProps {
  source: BrowseSource;
  onBack: () => void;
  /** Kept for the caller; the page no longer switches category itself (Categories lives on Home). */
  onOpenSource?: (source: BrowseSource) => void;
  onSelectMedia: (media: MediaItem) => void;
}

function interleaveMedia(a: MediaItem[], b: MediaItem[]): MediaItem[] {
  const out: MediaItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    for (const m of [a[i], b[i]]) {
      if (!m) continue;
      const k = `${m.mediaType}-${m.id}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(m);
      }
    }
  }
  return out;
}

export const BrowseScreen: React.FC<BrowseScreenProps> = ({ source, onBack, onSelectMedia }) => {
  const [items, setItems] = useState<MediaItem[]>([]);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  // The last page didn't load: the list stays, with a button to try that page again.
  const [failed, setFailed] = useState(false);
  const [sortBy, setSortBy] = useState<SortBy>('popularity.desc');
  const [pickerOpen, setPickerOpen] = useState(false);

  // Determine media type for discovery
  const activeType: TypeFilter = useMemo(() => {
    if (source.category?.filter) return source.category.filter;
    if (source.key.includes('movie')) return 'movie';
    if (source.key.includes('tv') || source.key === 'on-the-air') return 'tv';
    return 'all';
  }, [source]);

  // Initial genre from source if source is already a genre
  const initialGenreKey = useMemo(() => {
    if (source.category && GENRES.some(g => g.key === source.category?.key)) {
      return source.category.key;
    }
    return 'all';
  }, [source]);

  const [selectedGenreKey, setSelectedGenreKey] = useState<string>(initialGenreKey);

  // Available genres based on media type
  const availableGenres = useMemo(() => {
    const list = GENRES.filter(g => categorySupports(g, activeType));
    return [{ key: 'all', name: 'All' }, ...list];
  }, [activeType]);

  const loadingRef = useRef(false);
  // Bumped on sort/source/genre change so late responses are dropped.
  const generationRef = useRef(0);

  // Unified loader: handles standard source, language + genre, or genre-filtered discovery
  const fetchPage = useCallback(async (pageNum: number, sort: SortBy, genreKey: string): Promise<MediaItem[]> => {
    // 1. If 'all', load from source (or discover if source was originally a single genre category)
    if (genreKey === 'all') {
      if (source.category && GENRES.some(g => g.key === source.category?.key)) {
        if (activeType === 'all') {
          return bothTypes(
            discoverMedia({ type: 'movie', page: pageNum, sortBy: sort }),
            discoverMedia({ type: 'tv', page: pageNum, sortBy: sort })
          );
        }
        return discoverMedia({ type: activeType, page: pageNum, sortBy: sort });
      }
      return source.load(pageNum, sort);
    }

    // 2. Specific genre selected
    const genre = GENRES.find(g => g.key === genreKey);
    if (!genre) return source.load(pageNum, sort);

    // If base source has a language filter (e.g. Telugu, Hindi, Korean)
    const baseCategory = source.category ? getCategory(source.category.key) : undefined;
    const langCode = baseCategory?.language
      ?? (source.category?.key.startsWith('lang-') ? source.category.key.replace('lang-', '') : undefined);

    try {
      if (activeType === 'movie') {
        return await discoverMedia({
          type: 'movie',
          genres: genre.movie,
          language: langCode,
          page: pageNum,
          sortBy: sort
        });
      } else if (activeType === 'tv') {
        return await discoverMedia({
          type: 'tv',
          genres: genre.tv,
          language: langCode,
          page: pageNum,
          sortBy: sort
        });
      } else {
        return await bothTypes(
          discoverMedia({ type: 'movie', genres: genre.movie, language: langCode, page: pageNum, sortBy: sort }),
          discoverMedia({ type: 'tv', genres: genre.tv, language: langCode, page: pageNum, sortBy: sort })
        );
      }
    } catch (err) {
      // In-memory or offline fallback: load source and filter locally by genre IDs
      const raw = await source.load(pageNum, sort);
      const targetId = Number(activeType === 'tv' ? (genre.tv || genre.movie) : (genre.movie || genre.tv));
      const matches = targetId && !isNaN(targetId) ? raw.filter(i => i.genreIds?.includes(targetId)) : raw;
      // Nothing to stand in with: report the failure rather than end the list here.
      if (matches.length === 0) throw err;
      return matches;
    }
  }, [source, activeType]);

  const loadNext = useCallback(async (reset = false) => {
    if (loadingRef.current || (!hasMore && !reset)) return;
    loadingRef.current = true;
    setLoading(true);
    setFailed(false);
    const generation = generationRef.current;
    const next = reset ? 1 : page + 1;
    try {
      const result = await fetchPage(next, sortBy, selectedGenreKey);
      if (generation !== generationRef.current) return;
      setItems(prev => {
        const base = reset ? [] : prev;
        // A film and a show can share a TMDB number.
        const seen = new Set(base.map(i => `${i.mediaType}-${i.id}`));
        return [...base, ...result.filter(i => !seen.has(`${i.mediaType}-${i.id}`))];
      });
      setPage(next);
      setHasMore(result.length > 0 && next < 25);
    } catch (err) {
      console.warn('[BrowseScreen] page load failed:', err);
      if (generation === generationRef.current) setFailed(true);
    } finally {
      if (generation === generationRef.current) setLoading(false);
      loadingRef.current = false;
    }
  }, [fetchPage, page, hasMore, sortBy, selectedGenreKey]);

  // Reset and load when source changes
  useEffect(() => {
    generationRef.current++;
    loadingRef.current = false;
    const initialKey = source.category && GENRES.some(g => g.key === source.category?.key)
      ? source.category.key
      : 'all';
    setSelectedGenreKey(initialKey);
    setItems([]);
    setPage(0);
    setHasMore(true);
    setFailed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source.key]);

  // Reload when genre or sort changes
  const initialLoadRef = useRef(true);
  useEffect(() => {
    if (initialLoadRef.current) {
      initialLoadRef.current = false;
    }
    generationRef.current++;
    loadingRef.current = false;
    setItems([]);
    setPage(0);
    setHasMore(true);
    setFailed(false);
    loadNext(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGenreKey, sortBy, source.key]);

  const changeGenre = (next: string) => {
    if (next === selectedGenreKey) return;
    generationRef.current++;
    loadingRef.current = false;
    setSelectedGenreKey(next);
    setItems([]);
    setPage(0);
    setHasMore(true);
    setFailed(false);
  };

  const changeSort = (next: SortBy) => {
    if (next === sortBy) return;
    generationRef.current++;
    loadingRef.current = false;
    setSortBy(next);
    setItems([]);
    setPage(0);
    setHasMore(true);
    setFailed(false);
  };

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    // After a failure only the button asks again, or every scroll would repeat the request.
    if (!failed && el.scrollHeight - el.scrollTop - el.clientHeight < 600) loadNext();
  };


  const displayTitle = useMemo(() => {
    if (selectedGenreKey !== 'all') {
      const genre = GENRES.find(g => g.key === selectedGenreKey);
      if (genre) {
        const baseCat = source.category ? getCategory(source.category.key) : undefined;
        if (baseCat?.language || source.category?.key.startsWith('lang-')) {
          const langName = baseCat ? baseCat.name : '';
          const suffix = activeType === 'movie' ? ' Movies' : activeType === 'tv' ? ' TV Shows' : ' Movies & Shows';
          return `${langName} ${genre.name}${suffix}`;
        }
        if (source.key.includes('movie')) return `${genre.name} Movies`;
        if (source.key.includes('tv')) return `${genre.name} TV Shows`;
        return `${source.title} · ${genre.name}`;
      }
    }
    return source.title;
  }, [source, selectedGenreKey, activeType]);

  return (
    <div onScroll={handleScroll} className="screen-scroll" style={{ paddingBottom: '110px' }}>
      {/* Sticky Header with Title and Categories Button */}
      <div className="screen-bar">
        <button
          onClick={() => { hapticLight(); onBack(); }}
          className="interactive btn-ghost round"
          aria-label="Back"
        >
          <ArrowLeft size={20} />
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1 className="screen-title browse-title">
            {displayTitle}
          </h1>
          {selectedGenreKey !== 'all' && (
            <span style={{ fontSize: '11px', color: 'var(--accent-primary)', fontWeight: 700 }}>
              Filtered by genre
            </span>
          )}
        </div>
        {/* One control for the list's order; genres are the chips below. (The page used to have a
            Categories picker, a genre chip bar and a row of sort chips.) */}
        <button
          onClick={() => { hapticLight(); setPickerOpen(true); }}
          aria-label="Sort"
          className="interactive btn-ghost sort-btn"
        >
          <ArrowUpDown size={14} />
          <span>{SORT_OPTIONS.find(o => o.id === sortBy)?.label ?? 'Sort'}</span>
          <ChevronDown size={14} />
        </button>
      </div>

      {/* Genre Filter Chip Bar */}
      <div style={{ padding: '10px 0 4px 0' }}>
        <div
          className="rail"
          style={{
            gap: '8px',
            padding: '0 16px',
            scrollbarWidth: 'none',
            WebkitOverflowScrolling: 'touch'
          }}
        >
          {availableGenres.map(genre => {
            const active = selectedGenreKey === genre.key;
            return (
              <button
                key={genre.key}
                onClick={() => {
                  hapticSelection();
                  changeGenre(active && genre.key !== 'all' ? 'all' : genre.key);
                }}
                className={`interactive glass-pill chip ${active ? 'active' : ''}`}
                aria-pressed={active}
                style={{
                  padding: '6px 14px',
                  borderRadius: 'var(--radius-full)',
                  fontSize: '12px',
                  fontWeight: active ? 700 : 600,
                  whiteSpace: 'nowrap',
                  // Selected: the frosted lens (.chip.active), as everywhere else in the app.
                  color: active ? undefined : 'var(--text-secondary)',
                  transition: 'all 0.18s ease'
                }}
              >
                {genre.name}
              </button>
            );
          })}
        </div>
      </div>

      {/* Poster Grid */}
      <div className="grid-collection" style={{ padding: '4px 16px' }}>
        {items.map(media => (
          <PosterCard key={`${media.mediaType}-${media.id}`} media={media} onSelect={onSelectMedia} />
        ))}
        {items.length === 0 && loading && Array.from({ length: 9 }).map((_, i) => (
          <div key={i} className="skeleton" style={{ borderRadius: 'var(--radius-md)', paddingTop: '145%' }} />
        ))}
      </div>

      {loading && items.length > 0 && (
        <div role="status" aria-label="Loading more" style={{ display: 'flex', justifyContent: 'center', padding: '20px', color: 'var(--text-secondary)' }}>
          <Loader2 size={22} className="animate-spin" aria-hidden="true" />
        </div>
      )}

      {!loading && failed && items.length > 0 && (
        <ErrorState compact message={catalogErrorText("Couldn't load more titles. Check your connection.")} onRetry={() => loadNext()} />
      )}

      {!loading && items.length === 0 && (
        <div style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--text-secondary)' }}>
          <p style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)', marginBottom: '8px' }}>
            No titles found
          </p>
          <p style={{ fontSize: '13px', marginBottom: '16px' }}>
            {selectedGenreKey !== 'all'
              ? `No ${GENRES.find(g => g.key === selectedGenreKey)?.name || ''} titles found in this list.`
              : catalogErrorText(`Couldn't load ${source.title} right now. Check your connection and try again.`)}
          </p>
          {selectedGenreKey !== 'all' ? (
            <button
              onClick={() => changeGenre('all')}
              className="interactive glass-pill chip active"
              style={{ padding: '8px 18px', borderRadius: 'var(--radius-full)', fontSize: '12px', fontWeight: 700 }}
            >
              Show All Genres
            </button>
          ) : (
            <button
              onClick={() => loadNext(true)}
              className="interactive glass-pill chip active"
              style={{ padding: '8px 18px', borderRadius: 'var(--radius-full)', fontSize: '12px', fontWeight: 700 }}
            >
              Retry
            </button>
          )}
        </div>
      )}

      <CategoryPicker
        open={pickerOpen}
        presentation="card"
        title="Sort by"
        sections={[{ items: SORT_OPTIONS.map(o => ({ key: o.id, name: o.label })) }]}
        selectedKey={sortBy}
        onSelect={key => { hapticSelection(); setPickerOpen(false); changeSort(key as SortBy); }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
};
