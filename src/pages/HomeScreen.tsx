// HomeScreen.tsx - Netflix-style home. Rows are built from one unified
// category pool (movies + TV, every language and genre) and ordered by what
// the viewer watches; rows below the fold load when scrolled near.
import React, { useSyncExternalStore, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, ChevronDown, X, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { clearPersistedCache } from '../services/persistentCache.ts';
import { getTrending, getRecommendations, catalogErrorText, hasTmdbKey, getMediaDetails, discoverUpcoming, discoverMedia, type MediaItem, imageSrcSet } from '../providers/cineHypeCore.ts';
import { getWatchHistory, getBookmarks, removeWatchHistory, subscribeLibraryChanges, type WatchHistoryItem } from '../services/historyService.ts';
import {
  ON_THE_AIR,
  POPULAR_MOVIES,
  POPULAR_TV,
  TOP_RATED_MOVIES,
  TOP_RATED_TV,
  TRENDING_ALL,
  type BrowseSource,
  type SortBy
} from '../services/browseSources.ts';
import {
  categorySource,
  categorySupports,
  getCategory,
  type Category,
  type TypeFilter
} from '../services/categories.ts';
import { computeTaste, EMPTY_TASTE, type Taste } from '../services/tasteService.ts';
import { blendRecommendations, seedWeight, trustedRating } from 'streamkit/core/recommend.ts';
import { HeroCarousel } from '../components/HeroCarousel.tsx';
import { PosterCard } from '../components/PosterCard.tsx';
import { QuickPreview } from '../components/QuickPreview.tsx';
import { FadeImage } from 'streamkit/ui/FadeImage.tsx';
import { ErrorState } from 'streamkit/ui/ErrorState.tsx';
import { GenrePicker } from '../components/GenrePicker.tsx';
import { AccountAvatarButton } from '../components/AccountAvatarButton.tsx';
import { hapticLight, hapticMedium } from '../services/hapticsService.ts';
import { Priority, prefetchStream, warmStreams } from '../providers/index.ts';
import { dismissedVersion, getDismissed, subscribeDismissed } from 'streamkit/core/dismissed.ts';
import { getPickedGenres, PICKED_GENRES_EVENT } from 'streamkit/core/onboarding.ts';
import { NOT_INTERESTED_KEY, PICKED_GENRES_KEY } from '../services/suggestionPrefs.ts';
import { daypart, newEpisodeFor, shortDate, type Daypart } from '../services/following.ts';
import { Clock as ClockIcon } from 'lucide-react';

interface HomeScreenProps {
  // `rect`: where the tapped artwork is, so the title page can open from it.
  onSelectMedia: (item: MediaItem, rect?: DOMRect) => void;
  onPlayMedia: (item: MediaItem, season?: number, episode?: number) => void;
  onOpenSource: (source: BrowseSource) => void;
  // True while another screen covers Home (no auto-advance / polling).
  paused: boolean;
}

// Top selection strictly has TV Shows and Movies (like Netflix)

// Scroll distance after which the hero is mostly gone and the top bar turns solid.
const HERO_SCROLL_PX = 280;

const MAX_RAILS = 16;
const cat = (key: string) => getCategory(key)!;

// Curated genres and moods matching Netflix-style discovery
const DEFAULT_GENRES = ['action', 'comedy', 'romance', 'scifi', 'thriller', 'horror', 'crime', 'animation', 'drama', 'documentary'];
const DEFAULT_MOODS = ['feel-good', 'edge-of-seat', 'mind-bending', 'family-night'];

// Ordered list of rows for a tab. Taste-based rows come first so the top of
// the feed feels personal; the rest fills in a varied, de-duplicated catalogue.
function buildRails(filter: TypeFilter, taste: Taste, part: Daypart = 'evening'): BrowseSource[] {
  const rails: BrowseSource[] = [];
  const add = (src: BrowseSource | null) => { if (src && !rails.some(r => r.key === src.key)) rails.push(src); };
  const addCat = (c: Category, title?: string) => {
    if (categorySupports(c, filter)) add(categorySource(c, filter, { title }));
  };

  if (taste.hasSignal) {
    const [topGenre, secondGenre, thirdGenre] = taste.genres;
    if (topGenre) addCat(topGenre, `Because You Like ${topGenre.name}`);
    if (secondGenre) addCat(secondGenre, `More ${secondGenre.name} for You`);
    if (thirdGenre) addCat(thirdGenre, `Top ${thirdGenre.name} Titles`);
  }

  if (filter === 'tv') {
    add(POPULAR_TV); add(ON_THE_AIR); add(TOP_RATED_TV);
  } else if (filter === 'movie') {
    add(POPULAR_MOVIES); add(TOP_RATED_MOVIES);
  } else if (part === 'morning' || part === 'afternoon') {
    // Daytime: shows and new episodes first (shorter sittings); evenings and nights lead with films.
    add(POPULAR_TV); add(ON_THE_AIR); add(POPULAR_MOVIES); add(TOP_RATED_MOVIES);
  } else {
    add(POPULAR_MOVIES); add(POPULAR_TV); add(TOP_RATED_MOVIES); add(ON_THE_AIR);
  }

  // Interleave the genres and moods
  const moods = DEFAULT_MOODS.map(cat);
  const genres = DEFAULT_GENRES.map(cat);
  for (let i = 0; i < Math.max(moods.length, genres.length); i++) {
    for (const c of [genres[i], moods[i]]) if (c) addCat(c);
  }
  return rails.slice(0, MAX_RAILS);
}


const RailHeader: React.FC<{ title: string; onSeeAll?: () => void }> = ({ title, onSeeAll }) => (
  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 20px', marginBottom: '10px' }}>
    <h2 style={{ fontSize: '17px', fontWeight: 800, color: 'var(--text-primary)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</h2>
    {onSeeAll && (
      <button
        onClick={() => { hapticLight(); onSeeAll(); }}
        className="interactive"
        aria-label={`See all ${title}`}
        style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: '12px', fontWeight: 600, display: 'flex', alignItems: 'center', whiteSpace: 'nowrap', flexShrink: 0 }}
      >
        <span>See all</span>
        <ChevronRight size={16} />
      </button>
    )}
  </div>
);

// One rail that fetches its first page only once it nears the viewport.
const LazyRail: React.FC<{
  source: BrowseSource;
  onSelectMedia: (m: MediaItem) => void;
  onPreview: (m: MediaItem) => void;
  onSeeAll: () => void;
}> = ({ source, onSelectMedia, onPreview, onSeeAll }) => {
  const holder = useRef<HTMLDivElement | null>(null);
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = holder.current;
    if (!el || near) return;
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { setNear(true); io.disconnect(); }
    }, { rootMargin: '500px' });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  useEffect(() => {
    if (!near) return;
    let cancelled = false;
    source.load(1, 'popularity.desc')
      .then(list => { if (!cancelled) { setItems(list); warmStreams(list, 3); } })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [near, source]);

  // A row that loaded empty is dropped rather than shown as a blank header.
  if (failed || (items !== null && items.length === 0)) return null;
  return (
    <div ref={holder} style={{ padding: '18px 0 4px 0', minHeight: '220px' }}>
      <RailHeader title={source.title} onSeeAll={onSeeAll} />
      <div className="rail" style={{ gap: '10px', padding: '0 20px 6px 20px' }}>
        {items === null
          ? Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="skeleton" style={{ flex: '0 0 112px', height: '162px', borderRadius: 'var(--radius-md)' }} />
            ))
          : items.map(m => (
              <PosterCard key={`${m.mediaType}-${m.id}`} media={m} width={112} onSelect={onSelectMedia} onPreview={onPreview} />
            ))}
      </div>
    </div>
  );
};

// Rail whose items are already known (My List, Top 10, recommendations).
const ItemRail: React.FC<{
  title: string;
  items: MediaItem[];
  onSelectMedia: (m: MediaItem) => void;
  onPreview: (m: MediaItem) => void;
  onSeeAll?: () => void;
  ranked?: boolean;
}> = ({ title, items, onSelectMedia, onPreview, onSeeAll, ranked }) => (
  <div style={{ padding: '18px 0 4px 0' }}>
    <RailHeader title={title} onSeeAll={onSeeAll} />
    <div className="rail" style={{ gap: ranked ? '4px' : '10px', padding: '0 20px 6px 20px' }}>
      {items.map((m, i) => ranked ? (
        <div key={`${m.mediaType}-${m.id}`} className="top10-item">
          <span className="top10-num">{i + 1}</span>
          <PosterCard media={m} width={104} onSelect={onSelectMedia} onPreview={onPreview} />
        </div>
      ) : (
        <PosterCard key={`${m.mediaType}-${m.id}`} media={m} width={112} onSelect={onSelectMedia} onPreview={onPreview} />
      ))}
    </div>
  </div>
);

// "Because you watched X": TMDB recommendations for the latest title in history.
const BecauseYouWatched: React.FC<{ seed: WatchHistoryItem; watched: Set<string>; filter: TypeFilter; onSelectMedia: (m: MediaItem) => void; onPreview: (m: MediaItem) => void }> = ({ seed, watched, filter, onSelectMedia, onPreview }) => {
  // Kept with the seed they belong to, so a new seed shows nothing until its own list arrives.
  const seedKey = `${seed.type}-${seed.id}`;
  const [loaded, setLoaded] = useState<{ key: string; items: MediaItem[] }>({ key: '', items: [] });
  useEffect(() => {
    let cancelled = false;
    getRecommendations(seed.id, seed.type)
      .then(list => { if (!cancelled) { setLoaded({ key: `${seed.type}-${seed.id}`, items: list }); warmStreams(list, 3); } })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [seed.id, seed.type]);
  const items = loaded.key === seedKey ? loaded.items : [];
  // Titles already watched, or marked "Not interested", are not suggestions.
  useSyncExternalStore(subscribeDismissed, dismissedVersion);
  const out = getDismissed(NOT_INTERESTED_KEY);
  const shown = items.filter(m => !watched.has(`${m.mediaType}-${m.id}`) && !out.has(`${m.mediaType}-${m.id}`) && (filter === 'all' || m.mediaType === filter));
  if (shown.length < 4) return null;
  return <ItemRail title={`Because You Watched ${seed.title}`} items={shown} onSelectMedia={onSelectMedia} onPreview={onPreview} />;
};

// "Top picks for you": suggestions blended from the titles the viewer cared most about (finished,
// recent) and their My List, ranked by how many of those agree (streamkit/core/recommend.ts), never
// anything already watched or saved.
interface PickSeed { id: number; type: 'movie' | 'tv'; weight: number }
const PicksForYou: React.FC<{ seeds: PickSeed[]; exclude: Set<string>; filter: TypeFilter; onSelectMedia: (m: MediaItem) => void; onPreview: (m: MediaItem) => void }> = ({ seeds, exclude, filter, onSelectMedia, onPreview }) => {
  const [items, setItems] = useState<MediaItem[]>([]);
  const seedKey = seeds.map(h => `${h.type}-${h.id}`).join(',');
  useEffect(() => {
    let cancelled = false;
    Promise.allSettled(seeds.map(h => getRecommendations(h.id, h.type))).then(results => {
      if (cancelled) return;
      const lists = results.flatMap((r, i) => (r.status === 'fulfilled' ? [{ weight: seeds[i].weight, items: r.value }] : []));
      setItems(blendRecommendations(lists, {
        keyOf: m => `${m.mediaType}-${m.id}`,
        exclude: new Set([...exclude, ...getDismissed(NOT_INTERESTED_KEY)]),
        quality: m => trustedRating(m.voteAverage, m.voteCount),
        limit: 26
      }));
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedKey]);
  useSyncExternalStore(subscribeDismissed, dismissedVersion);
  const out = getDismissed(NOT_INTERESTED_KEY);
  const shown = items.filter(m => !out.has(`${m.mediaType}-${m.id}`) && (filter === 'all' || m.mediaType === filter));
  if (shown.length < 4) return null;
  return <ItemRail title="Top Picks for You" items={shown} onSelectMedia={onSelectMedia} onPreview={onPreview} />;
};

// A rail whose posters carry a small label (S2 E5 new, Dec 12).
const BadgeRail: React.FC<{ title: string; items: { media: MediaItem; badge: string }[]; onSelectMedia: (m: MediaItem) => void; onPreview: (m: MediaItem) => void }> = ({ title, items, onSelectMedia, onPreview }) => (
  <div style={{ padding: '18px 0 4px 0' }}>
    <RailHeader title={title} />
    <div className="rail" style={{ gap: '10px', padding: '0 20px 6px 20px' }}>
      {items.map(({ media, badge }) => (
        <PosterCard key={`${media.mediaType}-${media.id}`} media={media} width={104} badge={badge} onSelect={onSelectMedia} onPreview={onPreview} />
      ))}
    </div>
  </div>
);

// New Episodes: shows the viewer watched whose newest episode aired recently and is past where they
// are. Details are cached, so this costs nothing after the first visit of the day.
const NewEpisodes: React.FC<{ history: WatchHistoryItem[]; onSelectMedia: (m: MediaItem) => void; onPreview: (m: MediaItem) => void }> = ({ history, onSelectMedia, onPreview }) => {
  const [items, setItems] = useState<{ media: MediaItem; badge: string }[]>([]);
  const shows = history.filter(h => h.type === 'tv').slice(0, 10);
  const key = shows.map(h => `${h.id}:${h.season}:${h.episode}`).join(',');
  useEffect(() => {
    if (shows.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      Promise.allSettled(shows.map(h => getMediaDetails(h.id, 'tv'))).then(results => {
        if (cancelled) return;
        const found: { media: MediaItem; badge: string }[] = [];
        results.forEach((r, i) => {
          if (r.status !== 'fulfilled') return;
          const ep = newEpisodeFor({ season: shows[i].season, episode: shows[i].episode, progressPercent: shows[i].progressPercent }, r.value.lastEpisode);
          if (ep) found.push({ media: r.value, badge: `S${ep.season} E${ep.episode} new` });
        });
        setItems(found);
      });
    }, 900);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (items.length === 0) return null;
  return <BadgeRail title="New Episodes" items={items} onSelectMedia={onSelectMedia} onPreview={onPreview} />;
};

// Coming Soon: popular films out in the next months, in the viewer's favourite genre when known.
const ComingSoon: React.FC<{ genre?: Category; onSelectMedia: (m: MediaItem) => void; onPreview: (m: MediaItem) => void }> = ({ genre, onSelectMedia, onPreview }) => {
  const [items, setItems] = useState<{ media: MediaItem; badge: string }[]>([]);
  useSyncExternalStore(subscribeDismissed, dismissedVersion);
  useEffect(() => {
    let cancelled = false;
    discoverUpcoming('movie', genre?.movie).then(list => {
      if (!cancelled) setItems(list.slice(0, 15).map(m => ({ media: m, badge: shortDate(m.releaseDate) })));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [genre?.movie]);
  const out = getDismissed(NOT_INTERESTED_KEY);
  const shown = items.filter(i => !out.has(`${i.media.mediaType}-${i.media.id}`));
  if (shown.length < 4) return null;
  return <BadgeRail title={genre ? `Coming Soon in ${genre.name}` : 'Coming Soon'} items={shown} onSelectMedia={onSelectMedia} onPreview={onPreview} />;
};

// "I have ... minutes": opens a browse page of titles that fit the time.
const TIME_CHOICES: { key: string; label: string; type: 'movie' | 'tv'; minutes: number }[] = [
  { key: 'quick-episodes', label: 'Quick episodes', type: 'tv', minutes: 30 },
  { key: 'under-90', label: 'Films under 90 min', type: 'movie', minutes: 90 },
  { key: 'under-120', label: 'Films under 2 hours', type: 'movie', minutes: 120 }
];
function timeSource(c: (typeof TIME_CHOICES)[number]): BrowseSource {
  return { key: `time-${c.key}`, title: c.label, load: (page: number, sortBy: SortBy) => discoverMedia({ type: c.type, maxRuntime: c.minutes, page, sortBy, minVotes: 80 }) };
}
const TimePicker: React.FC<{ onOpenSource: (s: BrowseSource) => void }> = ({ onOpenSource }) => (
  <div style={{ padding: '18px 0 4px 0' }}>
    <RailHeader title="How Much Time Do You Have?" />
    <div className="rail" style={{ gap: '8px', padding: '0 20px 6px 20px' }}>
      {TIME_CHOICES.map(c => (
        <button
          key={c.key}
          onClick={() => { hapticLight(); onOpenSource(timeSource(c)); }}
          className="interactive glass-pill"
          style={{ padding: '9px 14px', borderRadius: 'var(--radius-pill)', fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)', display: 'inline-flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          <ClockIcon size={14} color="var(--accent-primary)" aria-hidden="true" />
          {c.label}
        </button>
      ))}
    </div>
  </div>
);

export const HomeScreen: React.FC<HomeScreenProps> = ({ onSelectMedia, onPlayMedia, onOpenSource, paused }) => {
  const [trending, setTrending] = useState<MediaItem[]>([]);
  const [trendingError, setTrendingError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [history, setHistory] = useState<WatchHistoryItem[]>(() => getWatchHistory());
  const [myList, setMyList] = useState<MediaItem[]>(() => getBookmarks());
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState<TypeFilter>('all');
  // Home shows movies and TV together; Movies / TV Shows is chosen in Categories (one place, not three).
  const mode: TypeFilter = 'all';
  const [taste, setTaste] = useState<Taste>(EMPTY_TASTE);
  const [preview, setPreview] = useState<MediaItem | null>(null);

  useEffect(() => subscribeLibraryChanges(() => { setHistory(getWatchHistory()); setMyList(getBookmarks()); }), []);

  // Re-learn taste when the set of watched / saved titles changes (not on
  // every progress tick, which only moves percentages).
  const tasteKey = `${history.map(h => `${h.type}-${h.id}`).join(',')}|${myList.length}`;
  useEffect(() => {
    let cancelled = false;
    computeTaste().then(t => { if (!cancelled) setTaste(t); }).catch(() => {});
    return () => { cancelled = true; };
  }, [tasteKey]);

  // Get what you were watching ready first, so Continue Watching plays at once.
  useEffect(() => {
    warmStreams(history.slice(0, 3).map(h => ({
      id: h.id,
      mediaType: h.type,
      title: h.title,
      language: h.language,
      // A finished episode means the next one is what you'll press.
      season: h.season,
      episode: h.type === 'tv' && h.episode ? (h.progressPercent >= 92 ? h.episode + 1 : h.episode) : undefined
    })), 3, Priority.FOCUS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasteKey]);

  useEffect(() => {
    let cancelled = false;
    setTrending([]);
    getTrending(mode, 'week')
      .then(items => {
        if (!cancelled) {
          setTrending(items);
          setTrendingError(false);
          items.slice(0, 3).forEach(m => prefetchStream({ id: m.id, type: m.mediaType, title: m.title }, { priority: Priority.FOCUS }));
          warmStreams(items, 6);
        }
      })
      .catch(() => { if (!cancelled) setTrendingError(true); });
    return () => { cancelled = true; };
  }, [attempt, mode]);

  const retry = useCallback(() => { setTrendingError(false); setAttempt(n => n + 1); }, []);

  // Pull down from the top to refresh: drops cached lists and reloads every row.
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const pullStart = useRef<number | null>(null);
  const PULL_TRIGGER = 64;

  // The top bar is a dark fade while it sits over the hero art; once the hero has scrolled away it
  // takes the theme's own background, so the Light theme gets a light bar (and readable wordmark).
  const [barSolid, setBarSolid] = useState(false);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const solid = e.currentTarget.scrollTop > HERO_SCROLL_PX;
    setBarSolid(prev => (prev === solid ? prev : solid));
  };

  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    pullStart.current = e.currentTarget.scrollTop <= 0 && !refreshing ? e.touches[0].clientY : null;
  };
  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (pullStart.current === null) return;
    const dy = e.touches[0].clientY - pullStart.current;
    if (dy <= 0 || e.currentTarget.scrollTop > 0) { if (pull) setPull(0); return; }
    setPull(Math.min(dy * 0.5, 96));
  };
  const onTouchEnd = () => {
    const shouldRefresh = pullStart.current !== null && pull >= PULL_TRIGGER;
    pullStart.current = null;
    setPull(0);
    if (!shouldRefresh) return;
    navigator.vibrate?.(10);
    setRefreshing(true);
    clearPersistedCache();
    setTrendingError(false);
    setAttempt(n => n + 1);
    setRefreshKey(k => k + 1);
    window.setTimeout(() => setRefreshing(false), 1100);
  };

  // Before there is any history, the genres picked on first launch stand in for taste.
  const [picked, setPicked] = useState<string[]>(() => getPickedGenres(PICKED_GENRES_KEY));
  useEffect(() => {
    const onPick = () => setPicked(getPickedGenres(PICKED_GENRES_KEY));
    window.addEventListener(PICKED_GENRES_EVENT, onPick);
    return () => window.removeEventListener(PICKED_GENRES_EVENT, onPick);
  }, []);
  const effectiveTaste = useMemo<Taste>(() => {
    if (taste.hasSignal || picked.length === 0) return taste;
    const genres = picked.map(k => getCategory(k)).filter((c): c is NonNullable<typeof c> => !!c);
    return genres.length ? { ...taste, genres, hasSignal: true } : taste;
  }, [taste, picked]);
  const part = useMemo(() => daypart(), []);
  const rails = useMemo(() => buildRails(mode, effectiveTaste, part), [mode, effectiveTaste, part]);
  const watched = useMemo(() => new Set(history.map(h => `${h.type}-${h.id}`)), [history]);
  const seed = history.find(h => h.progressPercent > 5);
  // Seeds for Top Picks: the history titles that say most about taste (not the one Because You
  // Watched already covers), then My List. Saved titles are not suggested back.
  // Recency is measured from when Home opened (render must stay pure; a few hours' drift is harmless).
  const [openedAt] = useState(() => Date.now());
  const pickSeeds = useMemo<PickSeed[]>(() => {
    const now = openedAt;
    const fromHistory = history
      .filter(h => !seed || h.id !== seed.id || h.type !== seed.type)
      .slice(0, 12)
      .map(h => ({ id: h.id, type: h.type, weight: seedWeight(h.progressPercent, h.lastWatchedAt, now) }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 4);
    const fromList = myList.slice(0, 2).map(m => ({ id: m.id, type: m.mediaType, weight: 0.8 }));
    return [...fromHistory, ...fromList];
  }, [history, myList, seed, openedAt]);
  const notSuggested = useMemo(() => new Set([...watched, ...myList.map(m => `${m.mediaType}-${m.id}`)]), [watched, myList]);
  const top10Source = TRENDING_ALL;
  const suggested = useMemo(() => effectiveTaste.genres, [effectiveTaste]);

  const openPicker = () => setPickerOpen(true);

  return (
    <div
      className="screen-scroll"
      style={{ paddingBottom: '110px', position: 'relative' }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
      onScroll={onScroll}
    >
      <div
        className={`ptr-indicator${refreshing ? ' spinning' : ''}`}
        aria-hidden
        style={{
          transform: `translate3d(-50%, ${refreshing ? 56 : pull - 40}px, 0) rotate(${refreshing ? 0 : pull * 4}deg)`,
          opacity: refreshing ? 1 : Math.min(1, pull / PULL_TRIGGER)
        }}
      >
        <RefreshCw size={18} />
      </div>
      {/* Top bar: wordmark + Categories + search, floating over the hero.
          Gradient only, no blur - a blurred sticky bar re-renders the whole
          feed under it on every scroll frame. */}
      <div
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 40,
          background: barSolid ? 'rgba(var(--bg-main-rgb), 0.96)' : 'linear-gradient(180deg, rgba(9,9,15,0.94) 0%, rgba(9,9,15,0.72) 70%, transparent 100%)',
          boxShadow: barSolid ? '0 1px 0 var(--border-subtle)' : 'none',
          padding: 'calc(var(--safe-top) + 12px) 20px 8px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
          {/* Brand mark */}
          <div style={{ display: 'flex', alignItems: 'baseline', flexShrink: 0 }}>
            <span style={{ fontSize: '24px', fontWeight: 900, letterSpacing: '-0.8px', color: 'var(--accent-primary)', textShadow: barSolid ? 'none' : '0 2px 12px rgba(0,0,0,0.6)' }}>CINE</span>
            <span style={{ fontSize: '24px', fontWeight: 900, letterSpacing: '-0.8px', color: barSolid ? 'var(--text-primary)' : '#fff', textShadow: barSolid ? 'none' : '0 2px 12px rgba(0,0,0,0.6)' }}>STREAM</span>
          </div>

          {/* Action buttons (Categories and YouTube-style Account / Login) */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            <button
              onClick={() => { hapticLight(); openPicker(); }}
              className={`interactive ${barSolid ? 'glass-pill' : 'glass-pill-dark'}`}
              aria-label="Browse Categories"
              style={{ padding: '6px 12px', borderRadius: 'var(--radius-full)', display: 'flex', alignItems: 'center', gap: '5px', color: barSolid ? 'var(--text-primary)' : '#fff', fontSize: '12px', fontWeight: 600 }}
            >
              <SlidersHorizontal size={14} />
              <span>Categories</span>
              <ChevronDown size={14} />
            </button>
            <AccountAvatarButton />
          </div>
        </div>

      </div>

      {trendingError ? (
        <div style={{ paddingTop: 'calc(var(--safe-top) + 40px)' }}>
          <ErrorState message={catalogErrorText("Couldn't load movies and shows. Check your connection and try again.")} onRetry={hasTmdbKey() ? retry : undefined} />
        </div>
      ) : (
        <HeroCarousel items={trending} onPlay={item => onPlayMedia(item)} onOpenDetails={onSelectMedia} paused={paused} rankLabel="Trending" />
      )}

      {history.length > 0 && (
        <div style={{ padding: '24px 20px 8px 20px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <h2 style={{ fontSize: '17px', fontWeight: 700, color: 'var(--text-primary)' }}>Continue Watching</h2>
            </div>
            <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{history.length} {history.length === 1 ? 'title' : 'titles'}</span>
          </div>

          <div className="rail" style={{ gap: '14px', paddingBottom: '10px' }}>
            {history.map(item => {
              // The title's page (with its Resume button and episode list), not straight into the player.
              const openTitle = (el?: Element | null) => onSelectMedia({
                id: item.id,
                title: item.title,
                mediaType: item.type,
                poster: item.poster,
                backdrop: item.backdrop,
                overview: '',
                releaseDate: '',
                voteAverage: 0,
                genreIds: item.genreIds,
                language: item.language
              }, el?.getBoundingClientRect());
              return (
              <div
                key={`${item.type}-${item.id}`}
                onClick={e => { hapticMedium(); openTitle(e.currentTarget.firstElementChild); }}
                onKeyDown={e => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openTitle(e.currentTarget.firstElementChild); }
                }}
                role="button"
                tabIndex={0}
                aria-label={`Open ${item.title}`}
                className="interactive glass-panel"
                style={{ flex: '0 0 200px', borderRadius: 'var(--radius-md)', overflow: 'hidden', position: 'relative' }}
              >
                <div style={{ position: 'relative', height: '110px' }}>
                  <button
                    onClick={e => { e.stopPropagation(); hapticLight(); removeWatchHistory(item.id, item.type); }}
                    className="interactive"
                    aria-label={`Remove ${item.title} from Continue Watching`}
                    style={{ position: 'absolute', top: '6px', right: '6px', zIndex: 2, width: '26px', height: '26px', borderRadius: '50%', border: 'none', backgroundColor: 'rgba(0,0,0,0.65)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <X size={14} />
                  </button>
                  <FadeImage
                    {...imageSrcSet(item.backdrop || item.poster, '200px')}
                    alt={item.title}
                    loading="lazy"
                    onLoad={() => {
                      prefetchStream({
                        id: item.id,
                        type: item.type,
                        title: item.title,
                        language: item.language,
                        season: item.season,
                        episode: item.type === 'tv' && item.episode ? (item.progressPercent >= 92 ? item.episode + 1 : item.episode) : undefined
                      }, { priority: Priority.FOCUS });
                    }}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                  <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, transparent 40%, rgba(0,0,0,0.85) 100%)' }} />
                </div>
                <div style={{ width: '100%', height: '3px', backgroundColor: 'rgba(255,255,255,0.2)' }}>
                  <div style={{ width: `${Math.min(100, item.progressPercent)}%`, height: '100%', background: 'var(--accent-primary)' }} />
                </div>
                <div style={{ padding: '10px' }}>
                  <h4 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.title}</h4>
                  <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                    {item.type === 'tv' && item.season ? `S${item.season} E${item.episode} · ` : ''}{Math.round(item.progressPercent)}% watched
                  </span>
                </div>
              </div>
              );
            })}
          </div>
        </div>
      )}

      <NewEpisodes key={`new-${refreshKey}`} history={history} onSelectMedia={onSelectMedia} onPreview={setPreview} />

      {myList.length > 0 && (
        <ItemRail
          title="My List"
          items={myList}
          onSelectMedia={onSelectMedia}
          onPreview={setPreview}
        />
      )}

      {trending.length >= 5 && (
        <ItemRail
          title="Top 10 Today"
          items={trending.slice(0, 10)}
          onSelectMedia={onSelectMedia}
          onPreview={setPreview}
          onSeeAll={() => onOpenSource(top10Source)}
          ranked
        />
      )}

      {seed && <BecauseYouWatched key={`byw-${refreshKey}`} seed={seed} watched={watched} filter={mode} onSelectMedia={onSelectMedia} onPreview={setPreview} />}
      {history.length > 1 && (
        <PicksForYou seeds={pickSeeds} exclude={notSuggested} filter={mode} onSelectMedia={onSelectMedia} onPreview={setPreview} />
      )}

      {/* Its shortcuts open catalogue pages: nothing to offer while the catalogue cannot load. */}
      {!trendingError && <TimePicker onOpenSource={onOpenSource} />}
      <ComingSoon key={`soon-${refreshKey}`} genre={effectiveTaste.genres.find(g => g.movie)} onSelectMedia={onSelectMedia} onPreview={setPreview} />

      {rails.map(source => (
        <LazyRail
          key={`${source.key}-${refreshKey}`}
          source={source}
          onSelectMedia={onSelectMedia}
          onPreview={setPreview}
          onSeeAll={() => onOpenSource(source)}
        />
      ))}

      <GenrePicker
        open={pickerOpen}
        filter={pickerFilter}
        onFilterChange={setPickerFilter}
        suggested={suggested}
        onClose={() => setPickerOpen(false)}
        onSelect={(category, filter) => { setPickerOpen(false); onOpenSource(categorySource(category, filter)); }}
      />

      <QuickPreview
        media={preview}
        onClose={() => setPreview(null)}
        onPlay={m => onPlayMedia(m)}
        onOpenDetails={onSelectMedia}
      />
    </div>
  );
};
