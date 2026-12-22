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
import { FadeImage } from 'streamkit/ui/FadeImage.tsx';
import { PosterCard } from '../components/PosterCard.tsx';
import { ErrorState } from 'streamkit/ui/ErrorState.tsx';
import { TrailerModal } from '../components/TrailerModal.tsx';
import { findYouTubeFilms, type YouTubeFilm } from '../services/youtubeIndex.ts';
import { DownloadButton } from '../components/DownloadButton.tsx';
import { downloadsSupported, downloadId, startDownload, removeDownload, downloadEpisodes, episodesToDownload } from '../services/downloadService.ts';
import { useDownloads } from '../services/useDownloads.ts';
import { hapticLight, hapticMedium, hapticSelection, hapticSuccess } from '../services/hapticsService.ts';
import { Priority, languageName, prefetchStream, resolveStream } from '../providers/index.ts';
import { CalendarClock } from 'lucide-react';
import { deviceRegion, isReleased, type WatchProvider } from '../services/tmdb.ts';

const YouTubePlayer = lazy(() => import('../components/YouTubePlayer.tsx').then(m => ({ default: m.YouTubePlayer })));

const WATCH_KIND: Record<WatchProvider['kind'], string> = { stream: 'Subscription', free: 'Free', ads: 'Free with ads', rent: 'Rent', buy: 'Buy' };
import { shortDate } from '../services/following.ts';
import { Download as DownloadIcon } from 'lucide-react';
import { EpisodeSkeleton } from 'streamkit/ui/EpisodeSkeleton.tsx';

interface MediaDetailScreenProps {
  media: MediaItem;
  onBack: () => void;
  onPlay: (item: MediaItem, season?: number, episode?: number, episodes?: EpisodeItem[]) => void;
  onSelectMedia: (item: MediaItem) => void;
}

type DetailTab = 'episodes' | 'similar' | 'cast';

// How long a title page stays open before its stream is prepared in the background.
const PRELOAD_DWELL_MS = 1500;

const findHistory = (m: MediaItem): WatchHistoryItem | undefined =>
  getWatchHistory().find(h => h.id === m.id && h.type === m.mediaType);

export const MediaDetailScreen: React.FC<MediaDetailScreenProps> = ({ media, onBack, onPlay, onSelectMedia }) => {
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
  const [youTubeFilms, setYouTubeFilms] = useState<YouTubeFilm[]>([]);
  const [youTubeFilm, setYouTubeFilm] = useState<YouTubeFilm | null>(null);
  const closeYouTube = useCallback(() => setYouTubeFilm(null), []);
  const downloads = useDownloads();
  const canDownload = downloadsSupported();
  // A season download in progress: how many episodes were handed to the downloader so far.
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null);
  const [seasonPickerOpen, setSeasonPickerOpen] = useState(false);
  // The one episode tile whose full description is open (accordion).
  const [expandedEp, setExpandedEp] = useState<number | null>(null);

  const [progress, setProgress] = useState<Record<string, EpisodeProgress>>(() => getEpisodeProgress(media.id));

  useEffect(() => subscribeLibraryChanges(() => {
    setSaved(isBookmarked(media.id, media.mediaType));
    setHistory(findHistory(media));
    setProgress(getEpisodeProgress(media.id));
  }), [media]);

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

  // Full films on official YouTube channels (services/youtubeIndex.ts).
  useEffect(() => {
    if (isSeries) return;
    let cancelled = false;
    void findYouTubeFilms(media.id, deviceRegion(), media.language).then(films => { if (!cancelled) setYouTubeFilms(films); });
    return () => { cancelled = true; };
  }, [media.id, media.language, isSeries]);

  const shown: MediaItem = details ?? media;
  const year = shown.releaseDate ? shown.releaseDate.slice(0, 4) : '';
  const genres = details?.genres ?? [];
  const trailer = details?.trailers?.[0] ?? null;
  const cast = details?.cast ?? [];
  const similar = details?.recommendations ?? [];
  const seasons = details?.seasons?.filter(s => s.seasonNumber > 0) ?? [];
  const seasonLabel = (n: number) => seasons.find(x => x.seasonNumber === n)?.name || `Season ${n}`;
  const seasonSections: CategorySection[] = [{ items: seasons.map(x => ({ key: String(x.seasonNumber), name: x.name || `Season ${x.seasonNumber}` })) }];

  const metaParts = [
    isSeries ? 'Series' : 'Movie',
    year,
    shown.runtime ? `${shown.runtime} min` : null,
    isSeries && shown.numberOfSeasons ? `${shown.numberOfSeasons} Season${shown.numberOfSeasons === 1 ? '' : 's'}` : null,
    shown.voteAverage > 0 ? `★ ${shown.voteAverage}` : null
  ].filter(Boolean);

  // A finished last-watched episode means "up next" is the following one,
  // not a resume into its end credits.
  const finished = !!history && isEpisodeFinished(history);
  const upNext = isSeries && finished && history?.season === season
    ? episodes.find(e => e.seasonNumber === season && e.episodeNumber === (history.episode ?? 1) + 1)
    : undefined;

  const playLabel = upNext
    ? `Play S${upNext.seasonNumber}:E${upNext.episodeNumber}`
    : history
      ? (finished
        ? (isSeries && history.season ? `Rewatch S${history.season}:E${history.episode}` : 'Rewatch')
        : (isSeries && history.season ? `Resume S${history.season}:E${history.episode}` : 'Resume'))
      : isSeries ? 'Play S1:E1' : 'Play';

  const upcoming = !!shown.releaseDate && !isReleased(shown.releaseDate);

  const handlePlay = () => {
    if (isSeries) {
      if (upNext) {
        onPlay(media, upNext.seasonNumber, upNext.episodeNumber, episodes);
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
    { id: 'similar', label: 'More Like This' },
    ...(cast.length > 0 ? [{ id: 'cast' as DetailTab, label: 'Cast' }] : [])
  ];
  const activeTab = tabs.some(t => t.id === tab) ? tab : tabs[0].id;

  return (
    <div className="screen-scroll detail-screen">
      <div className="detail-backdrop">
        <FadeImage src={shown.backdrop || shown.poster} alt="" className="detail-backdrop-img" />
        <div className="detail-backdrop-shade" />
        <div className="detail-topbar">
          <button
            onClick={() => { hapticLight(); onBack(); }}
            className="interactive glass-pill-dark detail-icon-btn"
            aria-label="Back"
          >
            <ArrowLeft size={20} />
          </button>

          <div className="detail-topbar-actions">
            {trailer && (
              <button
                onClick={() => { hapticLight(); setTrailerOpen(true); }}
                className="interactive glass-pill-dark detail-icon-btn"
                aria-label="Watch trailer"
              >
                <Clapperboard size={20} />
              </button>
            )}
            <button
              onClick={() => { if (!saved) hapticSuccess(); else hapticLight(); toggleBookmark(media); }}
              className={`interactive glass-pill-dark detail-icon-btn detail-list-btn${saved ? ' saved' : ''}`}
              aria-label={saved ? 'In My List' : 'Add to My List'}
            >
              {saved ? <Check size={20} /> : <Plus size={20} />}
            </button>
          </div>
        </div>
      </div>

      <div className="detail-body">
        <div className="detail-heading">
          <div id="detail-poster-target" className="detail-poster-slot">
            <FadeImage src={shown.poster} alt={shown.title} className="detail-poster" />
          </div>
          <div className="detail-heading-text">
            <h1 className="detail-title">{shown.title}</h1>
            <div className="detail-meta">
              {metaParts.join('  •  ')}
            </div>
          </div>
        </div>

        {upcoming ? (
          // Announced, not out yet (Coming Soon): nothing can play; My List keeps it at hand.
          <div
            role="status"
            className="glass-panel detail-coming-soon"
          >
            <CalendarClock size={20} color="var(--accent-primary)" aria-hidden="true" />
            <span>Coming {shortDate(shown.releaseDate) || 'soon'}</span>
          </div>
        ) : (
          <button
            onClick={() => { hapticMedium(); handlePlay(); }}
            className="interactive detail-play"
          >
            <Play size={20} fill="#000" />
            <span>{playLabel}</span>
          </button>
        )}

        {canDownload && !isSeries && (() => {
          const rec = downloads.find(d => d.id === downloadId('movie', media.id));
          const done = rec?.state === 'completed';
          const failed = rec?.state === 'failed';
          const active = !!rec && !done && !failed;
          const label = !rec ? 'Download' : done ? 'Downloaded - tap to delete' : failed ? 'Download failed - tap to retry' : rec.state === 'stopped' ? `Paused at ${Math.round(rec.percent)}%` : `Downloading ${Math.round(rec.percent)}% - tap to cancel`;
          return (
            <button
              onClick={() => {
                hapticSelection();
                if (!rec || failed) startDownload(media).catch(err => console.warn('[downloads] start failed:', err));
                else void removeDownload(rec.id);
              }}
              className="interactive glass-panel detail-download"
            >
              {done ? <Check size={18} /> : failed ? <RotateCw size={17} /> : <Download size={18} />}
              <span>{label}</span>
              {active && rec && (
                <span style={{ position: 'absolute', left: 0, bottom: 0, height: 3, width: `${Math.round(rec.percent)}%`, background: 'var(--accent-primary)', transition: 'width 0.4s linear' }} />
              )}
            </button>
          );
        })()}

        {history && history.progressPercent > 0 && history.progressPercent < 98 && (
          <div style={{ height: '3px', backgroundColor: 'rgba(127,127,127,0.35)', borderRadius: '2px', marginBottom: '12px' }}>
            <div style={{ width: `${history.progressPercent}%`, height: '100%', backgroundColor: 'var(--accent-primary)', borderRadius: '2px' }} />
          </div>
        )}

        {youTubeFilms.length > 0 && (
          <section className="detail-where" aria-label="Free on YouTube">
            <h2 className="detail-where-title">Free on YouTube</h2>
            <div className="detail-youtube">
              {youTubeFilms.slice(0, 6).map(f => (
                <button key={f.videoId} onClick={() => { hapticMedium(); setYouTubeFilm(f); }} className="interactive glass-panel detail-youtube-btn">
                  <Play size={15} fill="currentColor" aria-hidden="true" />
                  <span>{languageName(f.language) ?? 'Watch'} <small>{f.channel} • {f.minutes} min</small></span>
                </button>
              ))}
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
          </section>
        )}

        {detailsError && (
          <ErrorState compact message={catalogErrorText("Couldn't load all details.")} onRetry={hasTmdbKey() ? () => setAttempt(n => n + 1) : undefined} />
        )}

        {shown.overview && (
          <p
            onClick={() => { hapticLight(); setExpanded(e => !e); }}
            style={{
              fontSize: '13px',
              color: 'var(--text-primary)',
              opacity: 0.85,
              lineHeight: '1.5',
              marginBottom: '8px',
              display: expanded ? 'block' : '-webkit-box',
              WebkitLineClamp: expanded ? undefined : 3,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden'
            }}
          >
            {shown.overview}
          </p>
        )}
        {genres.length > 0 && (
          <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '14px' }}>
            <span style={{ fontWeight: 700 }}>Genres: </span>{genres.join(', ')}
          </p>
        )}

        <div className="seg-track" style={{ marginBottom: '18px' }}>
          {tabs.map(t => {
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                onClick={() => { hapticLight(); setTab(t.id); }}
                className={`interactive seg-pill ${active ? 'active' : ''}`}
                style={{ padding: '8px 14px', fontSize: '13px' }}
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
                  className="interactive"
                  aria-haspopup="dialog"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '12px', padding: '10px 14px', marginBottom: '14px', background: 'var(--track-bg)', border: '1px solid var(--border-subtle)', borderRadius: '4px', color: 'var(--text-primary)', fontSize: '15px', fontWeight: 700 }}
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

            {episodesError && !loadingEpisodes ? (
              <ErrorState compact message={catalogErrorText("Couldn't load the episode list.")} onRetry={hasTmdbKey() ? () => setAttempt(n => n + 1) : undefined} />
            ) : loadingEpisodes ? (
              <EpisodeSkeleton />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {/* Download the whole season, one episode after another. */}
                {canDownload && episodes.length > 1 && (() => {
                  const left = episodesToDownload(media.id, episodes);
                  if (left === 0 && !bulk) return null;
                  return (
                    <button
                      onClick={() => {
                        if (bulk) return;
                        hapticSelection();
                        setBulk({ done: 0, total: left });
                        void downloadEpisodes(media, episodes, (done, total) => setBulk({ done, total })).finally(() => setBulk(null));
                      }}
                      disabled={!!bulk}
                      className="interactive glass-pill"
                      style={{ alignSelf: 'flex-start', padding: '8px 14px', borderRadius: 'var(--radius-pill)', fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                    >
                      <DownloadIcon size={15} aria-hidden="true" />
                      {bulk ? `Starting downloads ${bulk.done}/${bulk.total}…` : `Download season (${left} episode${left === 1 ? '' : 's'})`}
                    </button>
                  );
                })()}
                {episodes.map(ep => {
                  const current = history?.season === ep.seasonNumber && history.episode === ep.episodeNumber;
                  const expanded = expandedEp === ep.id;
                  const play = () => { hapticMedium(); onPlay(media, ep.seasonNumber, ep.episodeNumber, episodes); };
                  const p = progress[`${ep.seasonNumber}|${ep.episodeNumber}`];
                  const watchState = episodeWatchState(p);
                  const pct = p ? Math.min(99, Math.round((p.positionMs / p.durationMs) * 100)) : 0;
                  const status = watchState === 'finished' ? 'Watched'
                    : watchState === 'partial' ? `${pct}% watched`
                    : current ? 'Last watched'
                    : ep.runtime ? `${ep.runtime} min` : null;
                  return (
                    <div
                      key={ep.id}
                      role="button"
                      tabIndex={0}
                      aria-expanded={expanded}
                      // Tapping the tile opens (or closes) its description; opening
                      // another one closes this one. Only the thumbnail plays.
                      onClick={() => { hapticSelection(); setExpandedEp(expanded ? null : ep.id); }}
                      onKeyDown={e => {
                        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          setExpandedEp(expanded ? null : ep.id);
                        }
                      }}
                      className="interactive glass-panel"
                      aria-label={`Episode ${ep.episodeNumber}, ${ep.name}`}
                      style={{ borderRadius: 'var(--radius-md)', overflow: 'hidden', display: 'flex', gap: '14px', padding: '12px', alignItems: expanded ? 'flex-start' : 'center', opacity: watchState === 'finished' && !current ? 0.7 : 1 }}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        aria-label={`Play episode ${ep.episodeNumber}`}
                        onClick={e => { e.stopPropagation(); play(); }}
                        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); play(); } }}
                        style={{ position: 'relative', width: '124px', height: '70px', borderRadius: 'var(--radius-sm)', overflow: 'hidden', flexShrink: 0, background: 'var(--track-bg)', cursor: 'pointer' }}
                      >
                        {ep.still && <FadeImage src={ep.still} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
                        <div style={{ position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.25)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                          <div style={{ width: '30px', height: '30px', borderRadius: '50%', backgroundColor: 'rgba(255,255,255,0.25)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            <Play size={14} fill="#fff" color="#fff" style={{ marginLeft: '1px' }} />
                          </div>
                        </div>
                      </div>

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <h3 style={{
                          fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '-0.2px',
                          ...(expanded ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' as const, overflow: 'hidden' })
                        }}>
                          {ep.episodeNumber}. {ep.name}
                        </h3>
                        {status && (
                          <p style={{ fontSize: '12px', color: current || watchState === 'partial' ? 'var(--accent-primary)' : 'var(--text-muted)', marginTop: '3px', fontWeight: 600 }}>{status}</p>
                        )}
                        {(ep.overview || expanded) && (
                          <p style={{
                            fontSize: '12px', lineHeight: 1.45, color: 'var(--text-secondary)', marginTop: '4px',
                            ...(expanded ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' as const, overflow: 'hidden' })
                          }}>
                            {ep.overview || 'No description available for this episode.'}
                          </p>
                        )}
                      </div>

                      {canDownload && (
                        <DownloadButton
                          record={downloads.find(d => d.id === downloadId('tv', media.id, ep.seasonNumber, ep.episodeNumber))}
                          onStart={() => { hapticSelection(); startDownload(media, ep.seasonNumber, ep.episodeNumber, ep.name).catch(err => console.warn('[downloads] start failed:', err)); }}
                          onRemove={() => { hapticLight(); void removeDownload(downloadId('tv', media.id, ep.seasonNumber, ep.episodeNumber)); }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {activeTab === 'similar' && (
          details === null && !detailsError ? (
            <div className="grid-collection">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="skeleton" style={{ borderRadius: 'var(--radius-md)', paddingTop: '145%' }} />
              ))}
            </div>
          ) : similar.length === 0 ? (
            <p style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text-secondary)', fontSize: '13px' }}>No suggestions found for this title.</p>
          ) : (
            <div className="grid-collection">
              {similar.map(item => (
                <PosterCard key={`${item.mediaType}-${item.id}`} media={item} onSelect={onSelectMedia} />
              ))}
            </div>
          )
        )}

        {activeTab === 'cast' && (
          <div className="grid-collection">
            {cast.map(c => (
              <div key={c.id} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <div style={{ position: 'relative', width: '100%', paddingTop: '100%', borderRadius: '50%', overflow: 'hidden', backgroundColor: 'rgba(127,127,127,0.15)' }}>
                  {c.profile && <FadeImage src={c.profile} alt={c.name} loading="lazy" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
                </div>
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.25 }}>{c.name}</div>
                  <div style={{ fontSize: '11px', color: 'var(--text-secondary)', lineHeight: 1.25 }}>{c.character}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <TrailerModal trailer={trailerOpen ? trailer : null} title={shown.title} onClose={() => setTrailerOpen(false)} />
      {youTubeFilm && (
        <Suspense fallback={null}>
          <YouTubePlayer key={youTubeFilm.videoId} film={youTubeFilm} title={shown.title} onClose={closeYouTube} />
        </Suspense>
      )}
    </div>
  );
};
