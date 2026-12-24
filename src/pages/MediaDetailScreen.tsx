// MediaDetailScreen.tsx - Title page: banner, Play/Resume, My List, trailer,
// and tabs for episodes, cast and recommendations.
import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Check, Clapperboard, ChevronDown, Download, Play, Plus, RotateCw } from 'lucide-react';
import { CategoryPicker, type CategorySection } from 'streamkit/ui/CategoryPicker.tsx';
import {
  getMediaDetails,
  getTVSeasonEpisodes,
  type EpisodeItem,
  type MediaDetails,
  type MediaItem,
  catalogErrorText,
  hasTmdbKey
} from '../services/tmdb.ts';
import { episodeWatchState, getEpisodeProgress, getWatchHistory, isBookmarked, isEpisodeFinished, subscribeLibraryChanges, toggleBookmark, type EpisodeProgress, type WatchHistoryItem } from '../services/historyService.ts';
import { Capacitor } from '@capacitor/core';
import { getUserPreferences } from '../services/historyService.ts';
import { Ambient } from 'streamkit/ui/Ambient.tsx';
import { FadeImage } from 'streamkit/ui/FadeImage.tsx';
import { PosterCard } from '../components/PosterCard.tsx';
import { ErrorState } from 'streamkit/ui/ErrorState.tsx';
import { TrailerModal } from '../components/TrailerModal.tsx';
import type { YouTubeFilm, YouTubeResult } from '../services/youtubeFilms.ts';
import type { YouTubeSeries } from '../services/youtubeSeries.ts';
import { getYouTubeKey, saveYouTubePosition, youTubePosition } from '../services/youtubeKey.ts';
import { DownloadButton } from '../components/DownloadButton.tsx';
import { pressable } from '../components/pressable.ts';
import { downloadsSupported, downloadId, startDownload, removeDownload, downloadEpisodes, episodesToDownload, pauseDownload, resumeDownload } from '../services/downloadService.ts';
import { DeleteDownloadConfirm } from 'streamkit/ui/DownloadControls.tsx';
import { useDownloads } from '../services/useDownloads.ts';
import { nextEpisodeAfter, tmdbEpisodes, type NextEpisode } from '../services/nextEpisode.ts';
import { hapticLight, hapticMedium, hapticSelection, hapticSuccess } from '../services/hapticsService.ts';
import { holdDarkBars } from '../services/themeService.ts';
import { Priority, languageName, prefetchStream, resolveStream } from '../providers/index.ts';
import { CalendarClock } from 'lucide-react';
import { deviceRegion, getRecommendations, hasRegionalSuggestions, isReleased, inTheatricalWindow, getCollectionParts, type WatchProvider } from '../services/tmdb.ts';

const YouTubePlayer = lazy(() => import('streamkit/ui/YouTubePlayer.tsx').then(m => ({ default: m.YouTubePlayer })));

const WATCH_KIND: Record<WatchProvider['kind'], string> = { stream: 'Subscription', free: 'Free', ads: 'Free with ads', rent: 'Rent', buy: 'Buy' };
import { shortDate } from '../services/following.ts';
import { Download as DownloadIcon } from 'lucide-react';
import { EpisodeSkeleton } from 'streamkit/ui/EpisodeSkeleton.tsx';

interface MediaDetailScreenProps {
  media: MediaItem;
  onBack: () => void;
  onPlay: (item: MediaItem, season?: number, episode?: number, episodes?: EpisodeItem[]) => void;
  onSelectMedia: (item: MediaItem) => void;
  onOpenPerson: (person: { id: number; name: string }) => void;
}

type DetailTab = 'episodes' | 'collection' | 'similar' | 'cast';

// How long a title page stays open before its stream is prepared in the background.
const PRELOAD_DWELL_MS = 1500;

const findHistory = (m: MediaItem): WatchHistoryItem | undefined =>
  getWatchHistory().find(h => h.id === m.id && h.type === m.mediaType);

export const MediaDetailScreen: React.FC<MediaDetailScreenProps> = ({ media, onBack, onPlay, onSelectMedia, onOpenPerson }) => {
  const isSeries = media.mediaType === 'tv';
  const [details, setDetails] = useState<MediaDetails | null>(null);
  const [detailsError, setDetailsError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [season, setSeason] = useState(1);
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [loadingEpisodes, setLoadingEpisodes] = useState(isSeries);
  const [episodesError, setEpisodesError] = useState(false);
  const [saved, setSaved] = useState(() => isBookmarked(media.id, media.mediaType));
  const [history, setHistory] = useState(() => findHistory(media));
  const [tab, setTab] = useState<DetailTab>(isSeries ? 'episodes' : 'similar');
  const [expanded, setExpanded] = useState(false);
  const [trailerOpen, setTrailerOpen] = useState(false);
  const [youTube, setYouTube] = useState<YouTubeResult | null>(null);
  const [youTubeFilm, setYouTubeFilm] = useState<(YouTubeFilm & { episode?: string }) | null>(null);
  const [youTubeSeries, setYouTubeSeries] = useState<YouTubeSeries | null>(null);
  const [uploadOf, setUploadOf] = useState<typeof import('../services/youtubeSeries.ts').uploadOf | null>(null);
  const closeYouTube = useCallback(() => setYouTubeFilm(null), []);
  // The trailer and YouTube's player are black: light status bar icons over them.
  const blackScreen = trailerOpen || youTubeFilm !== null;
  useEffect(() => (blackScreen ? holdDarkBars() : undefined), [blackScreen]);
  const downloads = useDownloads();
  const canDownload = downloadsSupported();
  // A season download in progress: how many episodes were handed to the downloader so far.
  const [askDelete, setAskDelete] = useState(false);
  const [seasonPickerOpen, setSeasonPickerOpen] = useState(false);
  // The one episode tile whose full description is open (accordion).
  const [expandedEp, setExpandedEp] = useState<number | null>(null);

  const [progress, setProgress] = useState<Record<string, EpisodeProgress>>(() => getEpisodeProgress(media.id));

  useEffect(() => subscribeLibraryChanges(() => {
    setSaved(isBookmarked(media.id, media.mediaType));
    setHistory(findHistory(media));
    setProgress(getEpisodeProgress(media.id));
  }), [media]);

  // What follows a finished episode: the next one, or the start of the next season.
  const [following, setFollowing] = useState<{ after: string; to: NextEpisode | null } | null>(null);
  const watchedSeason = history?.season ?? 1;
  const watchedEpisode = history?.episode ?? 1;
  const watchedToEnd = isSeries && !!history && isEpisodeFinished(history);
  useEffect(() => {
    if (!watchedToEnd) return;
    let cancelled = false;
    nextEpisodeAfter(tmdbEpisodes(media.id), watchedSeason, watchedEpisode)
      .then(to => { if (!cancelled) setFollowing({ after: `${watchedSeason}|${watchedEpisode}`, to }); })
      .catch(() => { /* offline: Play offers the watched episode again */ });
    return () => { cancelled = true; };
  }, [media.id, watchedToEnd, watchedSeason, watchedEpisode]);

  // Resume on the season the viewer was last in.
  useEffect(() => {
    if (history?.season) setSeason(history.season);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Background stream prefetching for instant playback
  useEffect(() => {
    prefetchStream({
      id: media.id,
      type: media.mediaType,
      season: history?.season ?? season,
      episode: history?.episode ?? 1,
      title: media.title,
      language: media.language
    }, { priority: Priority.DETAIL });
  }, [media.id, media.mediaType, media.title, media.language, season, history?.season, history?.episode]);

  // "Faster start": once the viewer has stayed on this page for a moment, do the
  // full lookup (including the hidden web view that finds the real stream) so Play
  // finds it ready. It is the very request Play would make, so Play simply joins it.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const prefs = getUserPreferences();
    if (!prefs.preloadStreams || prefs.dataSaver) return;
    const timer = window.setTimeout(() => {
      resolveStream({
        id: media.id,
        type: media.mediaType,
        season: history?.season ?? season,
        episode: history?.episode ?? 1,
        language: media.language,
        title: media.title
      }).catch(() => undefined);
    }, PRELOAD_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [media.id, media.mediaType, media.title, media.language, season, history?.season, history?.episode]);

  useEffect(() => {
    let cancelled = false;
    setDetailsError(false);
    getMediaDetails(media.id, media.mediaType)
      .then(d => {
        if (cancelled) return;
        setDetails(d);
        if (!history?.season && d.seasons && d.seasons.length > 0) setSeason(d.seasons[0].seasonNumber);
      })
      .catch(() => { if (!cancelled) setDetailsError(true); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [media.id, media.mediaType, attempt]);

  useEffect(() => {
    if (!isSeries) return;
    let cancelled = false;
    setLoadingEpisodes(true);
    setEpisodesError(false);
    getTVSeasonEpisodes(media.id, season)
      .then(eps => { if (!cancelled) setEpisodes(eps); })
      .catch(() => { if (!cancelled) setEpisodesError(true); })
      .finally(() => { if (!cancelled) setLoadingEpisodes(false); });
    return () => { cancelled = true; };
  }, [media.id, isSeries, season, attempt]);

  // Full films on official YouTube channels (services/youtubeFilms.ts). The app's own list answers before
  // the page's details have loaded.
  useEffect(() => {
    if (isSeries) return;
    let cancelled = false;
    void import('../services/youtubeFilms.ts').then(m => m.listedYouTubeFilms(media.id, media.language))
      .then(films => { if (!cancelled && films.length) setYouTube(now => now ?? { films }); }, () => undefined);
    return () => { cancelled = true; };
  }, [isSeries, media.id, media.language]);

  // With the viewer's YouTube key, a search finds more. The wait keeps a page that is only passed through
  // from using up a daily search.
  useEffect(() => {
    if (isSeries || !details || !getYouTubeKey()) return;
    let cancelled = false;
    const film = {
      id: details.id,
      titles: [details.title, details.originalTitle].filter((t): t is string => !!t),
      year: details.releaseDate ? Number(details.releaseDate.slice(0, 4)) : undefined,
      runtime: details.runtime || undefined,
      people: details.cast.map(c => c.name)
    };
    const timer = window.setTimeout(() => {
      void import('../services/youtubeFilms.ts').then(async m => {
        const [found, listed] = await Promise.all([m.findYouTubeFilms(film, deviceRegion(), details.language), m.listedYouTubeFilms(film.id, details.language)]);
        if (!cancelled) setYouTube(m.withListed(found, listed));
      }).catch(() => undefined);
    }, 800);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [details, isSeries]);

  // Episodes on the rights holder's channel (services/youtubeSeries.ts), found the same way.
  useEffect(() => {
    if (!isSeries || !details || !getYouTubeKey()) return;
    let cancelled = false;
    const show = { id: details.id, titles: [details.title, details.originalTitle].filter((t): t is string => !!t), runtime: details.runtime || undefined, language: details.language };
    const timer = window.setTimeout(() => {
      void import('../services/youtubeSeries.ts').then(async m => {
        const found = await m.findYouTubeSeries(show, deviceRegion());
        if (cancelled) return;
        setUploadOf(() => m.uploadOf);
        setYouTubeSeries(found);
      }).catch(() => undefined);
    }, 800);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [details, isSeries]);

  // Suggestions for Indian-language titles take more requests, so they come after the page.
  const [suggestions, setSuggestions] = useState<MediaItem[] | null>(null);
  useEffect(() => {
    if (!details || !hasRegionalSuggestions(details)) return;
    let cancelled = false;
    getRecommendations(details.id, details.mediaType).catch(() => details.recommendations)
      .then(found => { if (!cancelled) setSuggestions(found); });
    return () => { cancelled = true; };
  }, [details]);

  // The other films of the series, when this one belongs to one.
  const collectionId = details?.collection?.id;
  const [parts, setParts] = useState<MediaItem[]>([]);
  useEffect(() => {
    if (!collectionId) return;
    let cancelled = false;
    getCollectionParts(collectionId).then(found => { if (!cancelled) setParts(found); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [collectionId, attempt]);

  const shown: MediaItem = details ?? media;
  const year = shown.releaseDate ? shown.releaseDate.slice(0, 4) : '';
  const genres = details?.genres ?? [];
  const trailer = details?.trailers?.[0] ?? null;
  const cast = details?.cast ?? [];
  // null: not known yet.
  const similar = details && hasRegionalSuggestions(details) ? suggestions : details?.recommendations ?? null;
  const seasons = details?.seasons?.filter(s => s.seasonNumber > 0) ?? [];
  const seasonLabel = (n: number) => seasons.find(x => x.seasonNumber === n)?.name || `Season ${n}`;
  const seasonSections: CategorySection[] = [{ items: seasons.map(x => ({ key: String(x.seasonNumber), name: x.name || `Season ${x.seasonNumber}` })) }];

  const metaParts = [
    isSeries ? 'Series' : 'Movie',
    year,
    inTheatricalWindow(shown) && isReleased(shown.releaseDate) ? `In cinemas since ${shortDate(shown.releaseDate)}` : null,
    shown.runtime ? `${shown.runtime} min` : null,
    isSeries && shown.numberOfSeasons ? `${shown.numberOfSeasons} Season${shown.numberOfSeasons === 1 ? '' : 's'}` : null,
    shown.voteAverage > 0 ? `★ ${shown.voteAverage}` : null
  ].filter(Boolean);

  // A finished last-watched episode means "up next" is the following one,
  // not a resume into its end credits.
  const finished = !!history && isEpisodeFinished(history);
  const upNext = isSeries && finished && following?.after === `${watchedSeason}|${watchedEpisode}` ? following.to : null;

  const playLabel = upNext
    ? `Play S${upNext.season}:E${upNext.episode}`
    : history
      ? (finished
        ? (isSeries && history.season ? `Rewatch S${history.season}:E${history.episode}` : 'Rewatch')
        : (isSeries && history.season ? `Resume S${history.season}:E${history.episode}` : 'Resume'))
      : isSeries ? 'Play S1:E1' : 'Play';

  const upcoming = !!shown.releaseDate && !isReleased(shown.releaseDate);

  const handlePlay = () => {
    if (isSeries) {
      if (upNext) {
        onPlay(media, upNext.season, upNext.episode, upNext.episodes);
        return;
      }
      const s = history?.season ?? 1;
      const e = history?.episode ?? 1;
      onPlay(media, s, e, s === season ? episodes : []);
    } else {
      onPlay(media);
    }
  };

  const tabs: { id: DetailTab; label: string }[] = [
    ...(isSeries ? [{ id: 'episodes' as DetailTab, label: 'Episodes' }] : []),
    ...(parts.length > 1 ? [{ id: 'collection' as DetailTab, label: 'Collection' }] : []),
    { id: 'similar', label: 'More Like This' },
    ...(cast.length > 0 ? [{ id: 'cast' as DetailTab, label: 'Cast' }] : [])
  ];
  const activeTab = tabs.some(t => t.id === tab) ? tab : tabs[0].id;

  return (
    <div className="screen-scroll detail-screen">
      <Ambient image={shown.backdrop || shown.poster} />
      <div className="detail-topbar">
        <button onClick={() => { hapticLight(); onBack(); }} className="interactive detail-icon-btn" aria-label="Back">
          <ArrowLeft size={20} />
        </button>
        {/* Appears once the big title has scrolled away. */}
        <span className="detail-topbar-title" aria-hidden="true" data-title={shown.title} />
        {trailer && (
          <button onClick={() => { hapticLight(); setTrailerOpen(true); }} className="interactive detail-icon-btn" aria-label="Watch trailer">
            <Clapperboard size={20} />
          </button>
        )}
        <button
          onClick={() => { if (!saved) hapticSuccess(); else hapticLight(); toggleBookmark(media); }}
          className={`interactive detail-icon-btn${saved ? ' saved' : ''}`}
          aria-label={saved ? 'In My List' : 'Add to My List'}
        >
          {saved ? <Check size={20} /> : <Plus size={20} />}
        </button>
      </div>
      <div className="detail-backdrop">
        <FadeImage src={shown.backdrop || shown.poster} alt="" className="detail-backdrop-img" />
        <div className="detail-backdrop-shade" />
      </div>

      <div className="detail-body">
        <div className="detail-heading">
          <div id="detail-poster-target" className="detail-poster-slot">
            <FadeImage src={shown.poster} alt={shown.title} className="detail-poster" />
          </div>
          <div className="detail-heading-text">
            <h1 className="detail-title">{shown.title}</h1>
            <div className="detail-meta">
              {metaParts.join(' · ')}
            </div>
          </div>
        </div>

        {upcoming ? (
          // Announced, not out yet (Coming Soon): nothing can play; My List keeps it at hand.
          <div
            role="status"
            className="btn-ghost detail-coming-soon"
          >
            <CalendarClock size={20} color="var(--accent-primary)" aria-hidden="true" />
            <span>Coming {shortDate(shown.releaseDate) || 'soon'}</span>
          </div>
        ) : (
          <button
            onClick={() => { hapticMedium(); handlePlay(); }}
            className="interactive btn-light detail-play"
          >
            <Play size={20} fill="currentColor" />
            <span>{playLabel}</span>
          </button>
        )}

        {canDownload && !isSeries && (() => {
          const rec = downloads.find(d => d.id === downloadId('movie', media.id));
          const done = rec?.state === 'completed';
          const failed = rec?.state === 'failed';
          const active = !!rec && !done && !failed;
          const paused = rec?.state === 'paused';
          const label = !rec ? 'Download' : done ? 'Downloaded - tap to delete' : failed ? 'Download failed - tap to retry'
            : paused ? `Paused at ${Math.round(rec.percent)}% - tap to resume`
            : rec.state === 'stopped' ? `Waiting at ${Math.round(rec.percent)}% - tap to pause`
            : `Downloading ${Math.round(rec.percent)}% - tap to pause`;
          return (
            <button
              onClick={() => {
                hapticSelection();
                if (!rec || failed) startDownload(media).catch(err => console.warn('[downloads] start failed:', err));
                else if (done) setAskDelete(true);
                else if (paused) void resumeDownload(rec.id);
                else void pauseDownload(rec.id);
              }}
              className="interactive btn-ghost detail-download"
            >
              {done ? <Check size={18} /> : failed ? <RotateCw size={17} /> : <Download size={18} />}
              <span>{label}</span>
              {active && rec && (
                <span style={{ position: 'absolute', left: 0, bottom: 0, height: 3, width: `${Math.round(rec.percent)}%`, background: 'var(--accent-primary)', transition: 'width 0.4s linear' }} />
              )}
            </button>
          );
        })()}

        <DeleteDownloadConfirm
          name={media.title}
          open={askDelete}
          finished
          onDelete={() => { void removeDownload(downloadId('movie', media.id)); }}
          onClose={() => setAskDelete(false)}
        />

        {history && history.progressPercent > 0 && history.progressPercent < 98 && (
          <div className="detail-progress">
            <div><i style={{ transform: `scaleX(${history.progressPercent / 100})` }} /></div>
            <span>{Math.round(history.progressPercent)}% watched</span>
          </div>
        )}

        {youTube && (
          <section className="detail-where" aria-label="Free on YouTube">
            <h2 className="detail-where-title">Free on YouTube</h2>
            <div className="detail-youtube">
              {youTube.films.length === 0 && <p>{youTube.problem ?? 'Its rights holder has no full version that plays here.'}</p>}
              {youTube.films.slice(0, 6).map(f => (
                <button key={f.videoId} onClick={() => { hapticMedium(); setYouTubeFilm(f); }} className="interactive glass-panel detail-youtube-btn">
                  <Play size={15} fill="currentColor" aria-hidden="true" />
                  <span>{languageName(f.language) ?? 'Watch'} <small>{f.channel} • {f.minutes} min</small></span>
                </button>
              ))}
              <p>Plays in YouTube&apos;s own player. <a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>YouTube Terms</a></p>
            </div>
          </section>
        )}

        {details?.watchProviders && (
          // Official services that carry the title here: full quality and every audio track, legally.
          <section className="detail-where" aria-label="Where to watch">
            <h2 className="detail-where-title">Where to watch</h2>
            <div className="detail-where-row">
              {details.watchProviders.providers.slice(0, 8).map(p => (
                <a
                  key={p.name}
                  href={details.watchProviders!.link}
                  target="_blank"
                  rel="noreferrer"
                  className="interactive detail-where-item"
                  onClick={() => hapticSelection()}
                >
                  {p.logo && <img src={p.logo} alt="" className="detail-where-logo" />}
                  <span className="detail-where-name">{p.name}</span>
                  <span className="detail-where-kind">{WATCH_KIND[p.kind]}</span>
                </a>
              ))}
            </div>
            <p className="detail-where-credit">Streaming data by JustWatch</p>
          </section>
        )}

        {detailsError && (
          <ErrorState compact message={catalogErrorText("Couldn't load all details.")} onRetry={hasTmdbKey() ? () => setAttempt(n => n + 1) : undefined} />
        )}

        {shown.overview && (
          <button type="button" aria-expanded={expanded} onClick={() => { hapticLight(); setExpanded(e => !e); }} className={`detail-about${expanded ? ' open' : ''}`}>
            <span>{shown.overview}</span>
          </button>
        )}
        {genres.length > 0 && (
          <p className="detail-genres">{genres.join(', ')}
          </p>
        )}

        <div className="seg-track" role="tablist">
          {tabs.map(t => {
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                role="tab"
                aria-selected={active}
                onClick={() => { hapticLight(); setTab(t.id); }}
                className={`interactive seg-pill ${active ? 'active' : ''}`}
              >
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {activeTab === 'episodes' && (
          <>
            {seasons.length > 1 && (
              <>
                <button
                  onClick={() => { hapticLight(); setSeasonPickerOpen(true); }}
                  className="interactive picker-btn"
                  aria-haspopup="dialog"
                >
                  <span>{seasonLabel(season)}</span>
                  <ChevronDown size={18} />
                </button>
                <CategoryPicker
                  open={seasonPickerOpen}
                  presentation="card"
                  title="Seasons"
                  sections={seasonSections}
                  selectedKey={String(season)}
                  onSelect={key => { hapticSelection(); setSeasonPickerOpen(false); setExpandedEp(null); setSeason(Number(key)); }}
                  onClose={() => { hapticLight(); setSeasonPickerOpen(false); }}
                />
              </>
            )}

            {youTubeSeries && (youTubeSeries.episodes.length > 0 || youTubeSeries.problem) && (
              <p className="youtube-note">
                {youTubeSeries.episodes.length > 0
                  ? <>Free on YouTube from {youTubeSeries.episodes[0].channel}: tap YouTube next to an episode. <a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener noreferrer">YouTube Terms</a></>
                  : youTubeSeries.problem}
              </p>
            )}
            {episodesError && !loadingEpisodes ? (
              <ErrorState compact message={catalogErrorText("Couldn't load the episode list.")} onRetry={hasTmdbKey() ? () => setAttempt(n => n + 1) : undefined} />
            ) : loadingEpisodes ? (
              <EpisodeSkeleton />
            ) : (
              <div className="tab-panel" style={{ display: 'flex', flexDirection: 'column' }}>
                {/* Download the whole season, one episode after another. */}
                {canDownload && episodes.length > 1 && (() => {
                  const left = episodesToDownload(media.id, episodes);
                  if (left === 0) return null;
                  return (
                    <button
                      onClick={() => {
                        hapticSelection();
                        void downloadEpisodes(media, episodes);
                      }}
                      className="interactive glass-pill"
                      style={{ alignSelf: 'flex-start', marginBottom: '8px', padding: '8px 14px', borderRadius: 'var(--radius-pill)', fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                    >
                      <DownloadIcon size={15} aria-hidden="true" />
                      {`Download season (${left} episode${left === 1 ? '' : 's'})`}
                    </button>
                  );
                })()}
                {episodes.map(ep => {
                  const current = history?.season === ep.seasonNumber && history.episode === ep.episodeNumber;
                  const expanded = expandedEp === ep.id;
                  const play = () => { hapticMedium(); onPlay(media, ep.seasonNumber, ep.episodeNumber, episodes); };
                  const upload = youTubeSeries && uploadOf?.(youTubeSeries.episodes, details?.seasons ?? [], { season: ep.seasonNumber, episode: ep.episodeNumber, name: ep.name });
                  const p = progress[`${ep.seasonNumber}|${ep.episodeNumber}`];
                  const watchState = episodeWatchState(p);
                  const pct = p ? Math.min(99, Math.round((p.positionMs / p.durationMs) * 100)) : 0;
                  const status = watchState === 'finished' ? 'Watched'
                    : watchState === 'partial' ? `${pct}% watched`
                    : current ? 'Last watched'
                    : ep.runtime ? `${ep.runtime} min` : null;
                  return (
                    // Tapping the row (or Enter on a remote) plays; the chevron opens the description.
                    <div
                      key={ep.id}
                      {...pressable(`Play episode ${ep.episodeNumber}, ${ep.name}${status ? `, ${status}` : ''}`, play)}
                      className={`media-row episode-row${expanded ? ' open' : ''}${watchState === 'finished' && !current ? ' done' : ''}`}
                    >
                      <div className="media-row-thumb">
                        {ep.still && <FadeImage src={ep.still} alt="" loading="lazy" />}
                        <span className="play-mark"><Play size={14} fill="currentColor" /></span>
                        {watchState === 'partial' && <span className="bar"><i style={{ transform: `scaleX(${pct / 100})` }} /></span>}
                      </div>
                      <div className="media-row-text">
                        <h3>{ep.episodeNumber}. {ep.name}</h3>
                        {status && <p className={`status${current || watchState === 'partial' ? ' live' : ''}`}>{status}</p>}
                        {(ep.overview || expanded) && <p className="about">{ep.overview || 'No description available for this episode.'}</p>}
                      </div>

                      <div className="media-row-actions">
                        {upload && (
                          <button
                            type="button"
                            className="interactive row-youtube"
                            aria-label={`Play episode ${ep.episodeNumber} on YouTube, from ${upload.channel}`}
                            onClick={e => { e.stopPropagation(); hapticMedium(); setYouTubeFilm({ ...upload, episode: `S${ep.seasonNumber}:E${ep.episodeNumber} ${ep.name}` }); }}
                          >
                            <Play size={12} fill="currentColor" aria-hidden="true" /> YouTube
                          </button>
                        )}
                        {canDownload && (
                          <DownloadButton
                            record={downloads.find(d => d.id === downloadId('tv', media.id, ep.seasonNumber, ep.episodeNumber))}
                            onStart={() => { hapticSelection(); startDownload(media, ep.seasonNumber, ep.episodeNumber, ep.name).catch(err => console.warn('[downloads] start failed:', err)); }}
                            onPause={() => { hapticLight(); void pauseDownload(downloadId('tv', media.id, ep.seasonNumber, ep.episodeNumber)); }}
                            onResume={() => { hapticLight(); void resumeDownload(downloadId('tv', media.id, ep.seasonNumber, ep.episodeNumber)); }}
                            onRemove={() => { hapticLight(); void removeDownload(downloadId('tv', media.id, ep.seasonNumber, ep.episodeNumber)); }}
                          />
                        )}
                        <button
                          type="button"
                          className="interactive row-more"
                          aria-expanded={expanded}
                          aria-label={`Description of episode ${ep.episodeNumber}`}
                          onClick={e => { e.stopPropagation(); hapticSelection(); setExpandedEp(expanded ? null : ep.id); }}
                        >
                          <ChevronDown size={20} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {activeTab === 'collection' && (
          <div className="grid-collection tab-panel">
            {parts.map(item => (
              <PosterCard key={item.id} media={item} badge={item.id === media.id ? 'This film' : undefined}
                onSelect={item.id === media.id ? () => undefined : onSelectMedia} />
            ))}
          </div>
        )}

        {activeTab === 'similar' && (
          similar === null && !detailsError ? (
            <div className="grid-collection">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="skeleton tile-skeleton" />
              ))}
            </div>
          ) : !similar?.length ? (
            <p style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text-secondary)', fontSize: '13px' }}>No suggestions found for this title.</p>
          ) : (
            <div className="grid-collection tab-panel">
              {similar.map(item => (
                <PosterCard key={`${item.mediaType}-${item.id}`} media={item} onSelect={onSelectMedia} />
              ))}
            </div>
          )
        )}

        {activeTab === 'cast' && (
          <div className="grid-collection tab-panel">
            {cast.map(c => (
              <button key={c.id} type="button" className="interactive cast-card" aria-label={`Films and shows with ${c.name}`} onClick={() => { hapticLight(); onOpenPerson(c); }}>
                <div style={{ position: 'relative', width: '100%', paddingTop: '100%', borderRadius: '50%', overflow: 'hidden', backgroundColor: 'rgba(127,127,127,0.15)' }}>
                  {c.profile && <FadeImage src={c.profile} alt={c.name} loading="lazy" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
                </div>
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.25 }}>{c.name}</div>
                  <div style={{ fontSize: '11px', color: 'var(--text-secondary)', lineHeight: 1.25 }}>{c.character}</div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      <TrailerModal trailer={trailerOpen ? trailer : null} title={shown.title} onClose={() => setTrailerOpen(false)} />
      {youTubeFilm && (
        <Suspense fallback={null}>
          <YouTubePlayer
            key={youTubeFilm.videoId}
            source={{ videoId: youTubeFilm.videoId }}
            title={shown.title}
            subtitle={[youTubeFilm.episode, languageName(youTubeFilm.language), `${youTubeFilm.channel} on YouTube`].filter(Boolean).join(' • ')}
            start={{ index: 0, seconds: youTubePosition(youTubeFilm.videoId) }}
            onPosition={at => saveYouTubePosition(youTubeFilm.videoId, at.seconds, at.duration)}
            onClose={closeYouTube}
          />
        </Suspense>
      )}
    </div>
  );
};
