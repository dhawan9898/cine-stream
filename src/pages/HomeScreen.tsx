// HomeScreen.tsx - Netflix-style home. Rows are built from one unified
// category pool (movies + TV, every language and genre) and ordered by what
// the viewer watches; rows below the fold load when scrolled near.
import React, { useSyncExternalStore, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { clearPersistedCache } from '../services/persistentCache.ts';
import { getTrending, getRecommendations, catalogErrorText, hasTmdbKey, getMediaDetails, discoverMedia, type MediaItem, imageSrcSet } from '../services/tmdb.ts';
import { getWatchHistory, getBookmarks, removeWatchHistory, subscribeLibraryChanges, type WatchHistoryItem } from '../services/historyService.ts';
import { removeWithUndo } from 'streamkit/core/undo.ts';
import { usePendingRemovalKey } from 'streamkit/ui/UndoToast.tsx';
import { useContinueWatching } from '../services/useContinueWatching.ts';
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
import { RailSection, RailSkeleton, ResumeCard } from 'streamkit/ui/Rail.tsx';
import { ErrorState } from 'streamkit/ui/ErrorState.tsx';
import { GenrePicker } from '../components/GenrePicker.tsx';
import { AccountAvatarButton } from '../components/AccountAvatarButton.tsx';
import { hapticLight, hapticMedium } from '../services/hapticsService.ts';
import { Priority, prefetchStream, warmStreams } from '../providers/index.ts';
import { dismissedVersion, getDismissed, subscribeDismissed } from 'streamkit/core/dismissed.ts';
import { getPickedGenres, PICKED_GENRES_EVENT } from 'streamkit/core/onboarding.ts';
import { NOT_INTERESTED_KEY, PICKED_GENRES_KEY } from '../services/suggestionPrefs.ts';
import { daypart, newEpisodeFor, type Daypart } from '../services/following.ts';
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
// Poster width in the rows.
const TILE_W = 124;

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


// How often a row that failed to load is asked for again before it waits for the next refresh.
const RAIL_RETRIES = 3;

// One rail that fetches its first page only once it nears the viewport.
const LazyRail: React.FC<{
  source: BrowseSource;
  onSelectMedia: (m: MediaItem) => void;
  onSeeAll: () => void;
}> = ({ source, onSelectMedia, onSeeAll }) => {
  const holder = useRef<HTMLElement | null>(null);
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [near, setNear] = useState(false);
  const [attempt, setAttempt] = useState(0);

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
      .then(list => { if (!cancelled) { setItems(list); setFailed(false); } })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [near, source, attempt]);

  // A failed row leaves an empty marker where it was. It asks again when the connection returns, or
  // when the viewer scrolls away and back to it: never on its own while it just sits there.
  useEffect(() => {
    const el = holder.current;
    if (!failed || !el || attempt >= RAIL_RETRIES) return;
    let away = false;
    let timer = 0;
    // Spread out, so the failed rows do not all ask at the same moment.
    const retry = () => {
      window.clearTimeout(timer);
      // The row stays collapsed until it loads: opening a skeleton would move its neighbours and set them retrying.
      timer = window.setTimeout(() => setAttempt(n => n + 1), Math.random() * 1500);
    };
    const io = new IntersectionObserver(entries => {
      const visible = entries.some(e => e.isIntersecting);
      if (!visible) away = true;
      else if (away) { away = false; retry(); }
    }, { rootMargin: '500px' });
    io.observe(el);
    window.addEventListener('online', retry);
    return () => { io.disconnect(); window.removeEventListener('online', retry); window.clearTimeout(timer); };
  }, [failed, attempt]);

  // A row that loaded empty is dropped rather than shown as a blank header.
  if (failed) return <section ref={holder} aria-hidden="true" />;
  if (items !== null && items.length === 0) return null;
  return (
    <RailSection ref={holder} title={source.title} onSeeAll={() => { hapticLight(); onSeeAll(); }}>
      {items === null
        ? <RailSkeleton width={TILE_W} />
        : items.map(m => (
            <PosterCard key={`${m.mediaType}-${m.id}`} media={m} width={TILE_W} onSelect={onSelectMedia} />
          ))}
    </RailSection>
  );
};

// Rail whose items are already known (My List, Top 10, recommendations).
const ItemRail: React.FC<{
  title: string;
  items: MediaItem[];
  onSelectMedia: (m: MediaItem) => void;
  onSeeAll?: () => void;
  ranked?: boolean;
}> = ({ title, items, onSelectMedia, onSeeAll, ranked }) => (
  <RailSection title={title} onSeeAll={onSeeAll && (() => { hapticLight(); onSeeAll(); })}>
      {items.map((m, i) => ranked ? (
        <div key={`${m.mediaType}-${m.id}`} className="top10-item">
          <span className="top10-num">{i + 1}</span>
          <PosterCard media={m} width={TILE_W} onSelect={onSelectMedia} />
        </div>
      ) : (
        <PosterCard key={`${m.mediaType}-${m.id}`} media={m} width={TILE_W} onSelect={onSelectMedia} />
      ))}
  </RailSection>
);

// "Because you watched X": TMDB recommendations for the latest title in history.
const BecauseYouWatched: React.FC<{ seed: WatchHistoryItem; watched: Set<string>; filter: TypeFilter; onSelectMedia: (m: MediaItem) => void }> = ({ seed, watched, filter, onSelectMedia }) => {
  // Kept with the seed they belong to, so a new seed shows nothing until its own list arrives.
  const seedKey = `${seed.type}-${seed.id}`;
  const [loaded, setLoaded] = useState<{ key: string; items: MediaItem[] }>({ key: '', items: [] });
  useEffect(() => {
    let cancelled = false;
    getRecommendations(seed.id, seed.type)
      .then(list => { if (!cancelled) { setLoaded({ key: `${seed.type}-${seed.id}`, items: list }); } })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [seed.id, seed.type]);
  const items = loaded.key === seedKey ? loaded.items : [];
  // Titles already watched, or marked "Not interested", are not suggestions.
  useSyncExternalStore(subscribeDismissed, dismissedVersion);
  const out = getDismissed(NOT_INTERESTED_KEY);
  const shown = items.filter(m => !watched.has(`${m.mediaType}-${m.id}`) && !out.has(`${m.mediaType}-${m.id}`) && (filter === 'all' || m.mediaType === filter));
  if (shown.length < 4) return null;
  return <ItemRail title={`Because You Watched ${seed.title}`} items={shown} onSelectMedia={onSelectMedia} />;
};

// "Top picks for you": suggestions blended from the titles the viewer cared most about (finished,
// recent) and their My List, ranked by how many of those agree (streamkit/core/recommend.ts), never
// anything already watched or saved.
interface PickSeed { id: number; type: 'movie' | 'tv'; weight: number }
const PicksForYou: React.FC<{ seeds: PickSeed[]; exclude: Set<string>; filter: TypeFilter; onSelectMedia: (m: MediaItem) => void }> = ({ seeds, exclude, filter, onSelectMedia }) => {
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
  return <ItemRail title="Top Picks for You" items={shown} onSelectMedia={onSelectMedia} />;
};

// A rail whose posters carry a small label (S2 E5 new, Dec 12).
const BadgeRail: React.FC<{ title: string; items: { media: MediaItem; badge: string }[]; onSelectMedia: (m: MediaItem) => void }> = ({ title, items, onSelectMedia }) => (
  <RailSection title={title}>
    {items.map(({ media, badge }) => (
      <PosterCard key={`${media.mediaType}-${media.id}`} media={media} width={TILE_W} badge={badge} onSelect={onSelectMedia} />
    ))}
  </RailSection>
);

// New Episodes: shows the viewer watched whose newest episode aired recently and is past where they
// are. Details are cached, so this costs nothing after the first visit of the day.
const NewEpisodes: React.FC<{ history: WatchHistoryItem[]; onSelectMedia: (m: MediaItem) => void }> = ({ history, onSelectMedia }) => {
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
  return <BadgeRail title="New Episodes" items={items} onSelectMedia={onSelectMedia} />;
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
  <RailSection title="How Much Time Do You Have?">
      {TIME_CHOICES.map(c => (
        <button
          key={c.key}
          onClick={() => { hapticLight(); onOpenSource(timeSource(c)); }}
          className="interactive picker-btn time-btn"
        >
          <ClockIcon size={14} color="var(--accent-primary)" aria-hidden="true" />
          {c.label}
        </button>
      ))}
  </RailSection>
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

  useEffect(() => subscribeLibraryChanges(() => { setHistory(getWatchHistory()); setMyList(getBookmarks()); }), []);

  // Re-learn taste when the set of watched / saved titles changes (not on
  // every progress tick, which only moves percentages).
  const tasteKey = `${history.map(h => `${h.type}-${h.id}`).join(',')}|${myList.length}`;
  useEffect(() => {
    let cancelled = false;
    computeTaste().then(t => { if (!cancelled) setTaste(t); }).catch(() => {});
    return () => { cancelled = true; };
  }, [tasteKey]);

  const removing = usePendingRemovalKey();
  // Only the latest 30: every finished show in the row costs a lookup, and history holds up to 1,000 titles.
  const recent = useMemo(() => history.slice(0, 30), [history]);
  const resumable = useContinueWatching(recent, paused).filter(r => removing !== `${r.item.type}-${r.item.id}`);
  // Get what you were watching ready first, so Continue Watching plays at once.
  const warmKey = resumable.slice(0, 3).map(r => `${r.item.type}-${r.item.id}-${r.season}-${r.episode}`).join(',');
  useEffect(() => {
    warmStreams(resumable.slice(0, 3).map(({ item: h, season, episode }) => ({
      id: h.id,
      mediaType: h.type,
      title: h.title,
      language: h.language,
      season,
      episode
    })), 3, Priority.FOCUS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [warmKey]);

  useEffect(() => {
    let cancelled = false;
    setTrending([]);
    getTrending(mode, 'week')
      .then(items => {
        if (!cancelled) {
          setTrending(items);
          setTrendingError(false);
          items.slice(0, 3).forEach(m => prefetchStream({ id: m.id, type: m.mediaType, title: m.title }, { priority: Priority.FOCUS }));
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

  // The top bar is clear over the hero art, and takes the page's background once that has scrolled away.
  const [barSolid, setBarSolid] = useState(false);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const solid = e.currentTarget.scrollTop > HERO_SCROLL_PX;
    setBarSolid(prev => (prev === solid ? prev : solid));
  };

  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    // Two fingers, or a zoomed-in screen being moved around, are not a pull.
    const zooming = e.touches.length > 1 || (window.visualViewport?.scale ?? 1) > 1.01;
    pullStart.current = !zooming && e.currentTarget.scrollTop <= 0 && !refreshing ? e.touches[0].clientY : null;
  };
  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (pullStart.current === null) return;
    if (e.touches.length > 1) { pullStart.current = null; setPull(0); return; }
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
      {/* No blur here: a blurred sticky bar re-renders the whole feed under it on every scroll frame. */}
      <header className={`home-bar${barSolid ? ' solid' : ''}`}>
        <span className="wordmark"><b>CINE</b>STREAM</span>
        <div className="home-bar-actions">
          <button onClick={() => { hapticLight(); openPicker(); }} className="interactive btn-ghost" aria-label="Browse Categories">
            <span>Categories</span>
            <ChevronDown size={15} aria-hidden="true" />
          </button>
          <AccountAvatarButton size={40} />
        </div>
      </header>

      {trendingError ? (
        <div style={{ paddingTop: 'calc(var(--safe-top) + 40px)' }}>
          <ErrorState message={catalogErrorText("Couldn't load movies and shows. Check your connection and try again.")} onRetry={hasTmdbKey() ? retry : undefined} />
        </div>
      ) : (
        <HeroCarousel items={trending} onPlay={item => onPlayMedia(item)} onOpenDetails={onSelectMedia} paused={paused} rankLabel="Trending" />
      )}

      {resumable.length > 0 && (
        <RailSection title="Continue Watching">
          {resumable.map(({ item, season, episode, upNext }) => (
            <ResumeCard
              key={`${item.type}-${item.id}`}
              title={item.title}
              meta={`${item.type === 'tv' && season ? `S${season} E${episode} · ` : ''}${upNext ? 'Up next' : `${Math.round(item.progressPercent)}% watched`}`}
              percent={upNext ? 0 : item.progressPercent}
              image={imageSrcSet(item.backdrop || item.poster, '290px')}
              label={`Open ${item.title}`}
              // The title's page (with its Resume button and episode list), not straight into the player.
              onOpen={rect => {
                hapticMedium();
                onSelectMedia({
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
                }, rect);
              }}
              onRemove={() => { hapticLight(); removeWithUndo({ key: `${item.type}-${item.id}`, label: item.title, commit: () => removeWatchHistory(item.id, item.type) }); }}
              onImageLoad={() => {
                prefetchStream({
                  id: item.id,
                  type: item.type,
                  title: item.title,
                  language: item.language,
                  season,
                  episode
                }, { priority: Priority.FOCUS });
              }}
            />
          ))}
        </RailSection>
      )}


      <NewEpisodes key={`new-${refreshKey}`} history={history} onSelectMedia={onSelectMedia} />

      {myList.length > 0 && (
        <ItemRail
          title="My List"
          items={myList}
          onSelectMedia={onSelectMedia}
         
        />
      )}

      {trending.length >= 5 && (
        <ItemRail
          title="Top 10 Today"
          items={trending.slice(0, 10)}
          onSelectMedia={onSelectMedia}
         
          onSeeAll={() => onOpenSource(top10Source)}
          ranked
        />
      )}

      {seed && <BecauseYouWatched key={`byw-${refreshKey}`} seed={seed} watched={watched} filter={mode} onSelectMedia={onSelectMedia} />}
      {history.length > 1 && (
        <PicksForYou seeds={pickSeeds} exclude={notSuggested} filter={mode} onSelectMedia={onSelectMedia} />
      )}

      {/* Its shortcuts open catalogue pages: nothing to offer while the catalogue cannot load. */}
      {!trendingError && <TimePicker onOpenSource={onOpenSource} />}

      {rails.map(source => (
        <LazyRail
          key={`${source.key}-${refreshKey}`}
          source={source}
          onSelectMedia={onSelectMedia}
         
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

    </div>
  );
};
