// VideoPlayer.tsx - Background stream resolution engine with dual ExoPlayer/WebPlayer (direct streams only, never iframes)
import { reportError } from '../services/errorReporter.ts';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { PlayerMessage, PlayerPill } from 'streamkit/player/PlayerMessage.tsx';
import { playerSleep } from 'streamkit/player/sleepTimer.ts';
import { isOnline, playbackProblem } from 'streamkit/player/playbackProblem.ts';
import { StreamLoading } from './StreamLoading.tsx';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { getTVSeasonEpisodes, type MediaItem, type EpisodeItem } from '../services/tmdb.ts';
import { isMeteredConnection, maxHeightFor } from '../services/trackMenus.ts';
import { subtitlesForPlayer, applyPreferredQuality, chooseStartAudio } from '../services/playbackPrefs.ts';
import { getResumePositionMs, getUserPreferences, saveWatchProgress } from '../services/historyService.ts';
import { rememberAudioChoice, rememberSubtitleChoice } from '../services/playerChoices.ts';
import { openNativeExoPlayer } from '../services/nativePlayer.ts';
import { ExoPlayerPlugin, type PlayEpisodeOption } from '../plugins/exoPlayerPlugin.ts';
import { findCompletedDownload } from '../services/downloadService.ts';
import { failedServerOf, nextEpisodeLinkIsAging } from '../services/playerRecovery.ts';
import { nextInSeason, nextSeasonEpisodes, tmdbEpisodes } from '../services/nextEpisode.ts';
import type { StreamSource, EpisodeItem as PlayerEpisode } from './WebPlayer.tsx';
// The web player (and hls.js, ~600 kB) loads only when a stream plays in the WebView: on the phone the
// native player plays it, and parsing hls.js there cost memory and time on every first open.
const WebPlayer = React.lazy(() => import('./WebPlayer.tsx').then(m => ({ default: m.WebPlayer })));
import { getTimings, resolveStream, forgetStream, prefetchUpcomingEpisodes, serverOptionsFor, discoverMoreServers, onServersChanged, reportPlayback, rememberServerPick, forgetServerPick, serverPickFor, type ResolvedStream, type ServerOption } from '../providers/index.ts';

// A stream counts as having played well once this much of it was watched (by the clock and by the
// position, so a seek does not count) without the player giving up on it.
const PLAYED_AFTER_MS = 3 * 60 * 1000;

interface VideoPlayerProps {
  media: MediaItem;
  season?: number;
  episode?: number;
  episodeList?: EpisodeItem[];
  onBack: () => void;
  onSelectEpisode?: (ep: EpisodeItem) => void;
  /** Called before onBack when the viewer wants their downloads instead. */
  onOpenDownloads?: () => void;
}

const isNative = Capacitor.isNativePlatform();
const NO_EPISODES: EpisodeItem[] = [];
const isEpisode = (at: { season?: number; episode?: number } | null, season: number, episode: number): boolean =>
  at?.season === season && at.episode === episode;

/** The native player's episode list: number, title, description and thumbnail of every episode. */
const forNativePlayer = (list: EpisodeItem[]): PlayEpisodeOption[] =>
  list.map(e => ({ id: String(e.id), number: String(e.episodeNumber), title: e.name || undefined, synopsis: e.overview || undefined, thumbnail: e.still || undefined }));

/** "S2:", as the native player labels a season, back to 2. */
const seasonOf = (prefix: string | undefined): number | undefined => {
  const n = parseInt((prefix ?? '').replace(/\D/g, ''), 10);
  return Number.isNaN(n) ? undefined : n;
};

function isDirectVideoUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('blob:') || url.startsWith('file:')) return true;
  const lower = url.toLowerCase();
  const path = lower.split('?')[0];
  return (
    /\.(m3u8|mpd|mp4|webm|mkv)($|\?)/.test(path) ||
    /\.(m3u8|mpd|mp4|webm|mkv)/.test(lower)
  );
}

// How long a resolved stream waits for the season's episode list before the native player is
// started without one (it then has no episode picker / next episode for this episode).
const EPISODE_LIST_WAIT_MS = 2500;
// The same wait when nothing is held up by it: the episode is playing already.
const LIST_WAIT_WHILE_PLAYING_MS = 30_000;
const NO_PLAYABLE_STREAM = "This server didn't return a playable stream. Try another server.";

// Longest a stream lookup may keep the loading page up (the lookup's own deadline is about 14 s).
const LOOKUP_GUARD_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); }
    );
  });
}

/** The servers that returned a stream for this title, as the players' Servers tile lists them. */
function serversFor(id: number, type: MediaItem['mediaType'], language: string | undefined, season: number, episode: number, langMode: string, playingServerId?: string): ServerOption[] {
  return serverOptionsFor({
    // The same fields the lookup was asked with: they make up the saved record's key.
    id, type, season, episode, languageMode: langMode, language
  }, playingServerId);
}

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  media,
  season = 1,
  episode = 1,
  episodeList = [],
  onBack,
  onSelectEpisode,
  onOpenDownloads
}) => {
  const isSeries = media.mediaType === 'tv';
  const [source, setSource] = useState<ResolvedStream | null>(null);
  // The web player's sleep timer lasts from episode to episode, and ends with the player.
  useEffect(() => () => playerSleep.cancel(), []);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<number>(0);
  // Bumped when the background search finds another server for this title (the Servers tile re-reads the list).
  const [serversVersion, setServersVersion] = useState<number>(0);
  const [langMode] = useState<string>('sub');
  // A server the viewer picked for this show earlier is asked first (see serverPicks.ts).
  const [selectedServerId, setSelectedServerId] = useState<string | undefined>(() => serverPickFor({ type: media.mediaType, id: media.id }));
  // Bumped by every pick in the native Servers tile: picking a server again after it failed must ask again.
  const [serverPicks, setServerPicks] = useState<number>(0);
  const show = { type: media.mediaType, id: media.id };
  const art = media.backdrop || media.poster || undefined;
  // Where the stream now loaded should start (the web player reads it; native gets it with play()).
  const [startMs, setStartMs] = useState<number>(0);
  const sourceRef = useRef<ResolvedStream | null>(null);
  // Servers whose stream failed for this title/episode: the next lookup skips them,
  // so "retry" reaches a different provider instead of the same dead one.
  const failedServersRef = useRef<{ key: string; servers: Set<string> }>({ key: '', servers: new Set() });
  const contentKey = `${media.mediaType}|${media.id}|${season}|${episode}`;
  // Search keys for title-search sources (FlixHQ, Jellyfin); not part of any cache key.
  const searchKeys = useMemo(() => {
    const year = parseInt((media.releaseDate ?? '').slice(0, 4), 10);
    return { originalTitle: media.originalTitle, year: Number.isFinite(year) ? year : undefined };
  }, [media.originalTitle, media.releaseDate]);
  const failedServers = (key: string = contentKey): string[] => (failedServersRef.current.key === key ? [...failedServersRef.current.servers] : []);
  const markServerFailed = (serverId: string | undefined, key: string = contentKey) => {
    if (!serverId) return;
    if (failedServersRef.current.key !== key) failedServersRef.current = { key, servers: new Set() };
    failedServersRef.current.servers.add(serverId);
  };
  // The native-event listeners below are set up once per episode change; this keeps
  // what they need to know about the current title (season, language, server) fresh.
  const latestRef = useRef({ contentKey, media, season, episode, langMode: 'sub', selectedServerId: undefined as string | undefined });
  useEffect(() => { latestRef.current = { contentKey, media, season, episode, langMode, selectedServerId }; });
  const [fetchedEpisodes, setFetchedEpisodes] = useState<EpisodeItem[]>([]);
  // The season whose episode-list request has finished (loaded or failed).
  const [listSettledFor, setListSettledFor] = useState<string | null>(null);

  // Holds the resume position requested by ExoPlayerActivity when an HTTP error triggers a fresh reload
  const reloadResumeMsRef = useRef<number | null>(null);
  // Tracks when ExoPlayerActivity already started a prefetched next episode on its own
  const nativePrefetchStartedEpRef = useRef<{ season: number; episode: number } | null>(null);
  // Stores the prefetched stream so the correct server is attributed if it fails or starts
  const prefetchedSourceRef = useRef<{ season: number; episode: number; source: ResolvedStream } | null>(null);

  // When the next episode's link was last handed to the native player (0: none to renew).
  const nextSentAtRef = useRef(0);
  const lastReportedMsRef = useRef(0);
  const prefetchNextRef = useRef<(currentEp: number, renew?: boolean) => void>(() => {});

  // Immediately open native ExoPlayer window when mounted on Android
  useEffect(() => {
    if (!isNative) return;
    // The player moved to this episode by itself (a prefetched next episode, see nextEpisodeStarted) and is
    // already playing it: opening it in its loading state again paused it on a spinner that no stream
    // would ever replace (the lookup below is skipped for this case).
    if (isEpisode(nativePrefetchStartedEpRef.current, season, episode)) return;
    ExoPlayerPlugin.open({
      title: media.title,
      episode: isSeries ? String(episode) : '1',
      seasonPrefix: isSeries ? `S${season}:` : '',
      mode: langMode,
      art
    }).catch(() => {});
  }, [media.title, art, isSeries, season, episode, langMode]);

  // Ensure episode list is available even when playback starts directly from Home or Library
  useEffect(() => {
    if (!isSeries) return;
    const hasSeasonEpisodes = episodeList.some(e => e.seasonNumber === season);
    if (hasSeasonEpisodes) return;

    let cancelled = false;
    getTVSeasonEpisodes(media.id, season)
      .then(eps => {
        if (!cancelled) setFetchedEpisodes(eps);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setListSettledFor(`${media.id}|${season}`);
      });
    return () => {
      cancelled = true;
    };
  }, [isSeries, media.id, season, episodeList]);

  const episodes = useMemo(() => {
    if (!isSeries) return [];
    const fromProp = episodeList.filter(e => e.seasonNumber === season);
    if (fromProp.length > 0) return fromProp;
    return fetchedEpisodes.filter(e => e.seasonNumber === season);
  }, [isSeries, episodeList, fetchedEpisodes, season]);

  const playerEpisodes = useMemo(() => forNativePlayer(episodes), [episodes]);

  // On the last episode of a season the next one is the first of the next season. Looked up from the
  // episode before it, so the player knows by the time it is needed.
  const [nextSeason, setNextSeason] = useState<{ key: string; episodes: EpisodeItem[] }>({ key: '', episodes: [] });
  const nearSeasonEnd = isSeries && episodes.length > 0 && episodes.filter(e => e.episodeNumber > episode).length <= 1;
  const seasonKey = `${media.id}|${season}`;
  const nextSeasonKnown = nextSeason.key === seasonKey;
  useEffect(() => {
    if (!nearSeasonEnd || nextSeasonKnown) return;
    let cancelled = false;
    nextSeasonEpisodes(tmdbEpisodes(media.id), season)
      .then(list => { if (!cancelled) setNextSeason({ key: seasonKey, episodes: list }); })
      .catch(() => {});
    return () => { cancelled = true; };
    // `episode`: a lookup that failed on the last episode but one is made again on the last.
  }, [nearSeasonEnd, nextSeasonKnown, media.id, season, episode, seasonKey]);
  const followingSeason = nextSeasonKnown ? nextSeason.episodes : NO_EPISODES;
  const upNext = !isSeries || episodes.length === 0 ? undefined : nextInSeason(episodes, season, episode) ?? followingSeason[0];
  const hasNextEpisode = upNext !== undefined;

  // The stream lookup below must not depend on the episode list: the list often arrives after the
  // stream, and re-running the lookup then handed the same stream to the player a second time,
  // which restarted playback from the old resume point. The hand-off reads the list from here
  // instead, waiting briefly for it when it is still on its way.
  const listReady = !isSeries || episodeList.some(e => e.seasonNumber === season) || listSettledFor === `${media.id}|${season}`;
  const listRef = useRef({ episodes, playerEpisodes, followingSeason, ready: listReady });
  const listWaitersRef = useRef<(() => void)[]>([]);
  useEffect(() => {
    listRef.current = { episodes, playerEpisodes, followingSeason, ready: listReady };
    if (listReady) listWaitersRef.current.splice(0).forEach(done => done());
  });
  const episodeListForHandOff = useCallback(async (maxWaitMs: number) => {
    if (isNative && !listRef.current.ready) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, maxWaitMs);
        listWaitersRef.current.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return listRef.current;
  }, []);

  const initialPositionMs = useMemo(
    () => getResumePositionMs(media.id, media.mediaType, season, episode),
    [media.id, media.mediaType, season, episode]
  );

  // How long the current stream has played, to tell the provider's record it played well.
  const playedRef = useRef<{ url?: string; fromMs: number; since: number; counted: boolean }>({ fromMs: 0, since: 0, counted: false });
  const notePlaying = (positionMs: number) => {
    const s = sourceRef.current;
    if (!s?.serverId) return;
    const r = playedRef.current;
    if (r.url !== s.url) { playedRef.current = { url: s.url, fromMs: positionMs, since: Date.now(), counted: false }; return; }
    if (!r.counted && positionMs - r.fromMs >= PLAYED_AFTER_MS && Date.now() - r.since >= PLAYED_AFTER_MS) {
      r.counted = true;
      reportPlayback(s.serverId, true);
    }
  };
  // The player gave up on a server's stream: its record learns it, and it stops being the show's pick.
  const noteFailed = (serverId: string | undefined, target = show) => {
    if (!serverId) return;
    reportPlayback(serverId, false);
    forgetServerPick(target, serverId);
  };

  // Track watch progress
  const saveProgress = useCallback((positionMs: number, durationMs: number, epOverride?: number, seasonOverride?: number) => {
    notePlaying(positionMs);
    if (durationMs <= 0) return;
    const activeEp = epOverride ?? episode;
    const activeSeason = seasonOverride ?? season;
    const epData = [...episodes, ...followingSeason].find(e => e.seasonNumber === activeSeason && e.episodeNumber === activeEp);
    saveWatchProgress({
      media,
      season: isSeries ? activeSeason : undefined,
      episode: isSeries ? activeEp : undefined,
      episodeName: epData?.name,
      progressPercent: (positionMs / durationMs) * 100,
      positionMs,
      durationMs
    });
  }, [media, season, episode, isSeries, episodes, followingSeason]);

  const resolveEpisodeTarget = useCallback((epNum: number, seasonNum: number = season): EpisodeItem => {
    const found = [...episodes, ...followingSeason].find(ep => ep.seasonNumber === seasonNum && ep.episodeNumber === epNum);
    if (found) return found;
    return {
      id: epNum,
      episodeNumber: epNum,
      seasonNumber: seasonNum,
      name: `Episode ${epNum}`,
      overview: '',
      still: ''
    };
  }, [episodes, followingSeason, season]);

  // What the native-event listeners call. They are registered once for the life of this screen and
  // read the current callbacks from here: re-registering on every change left short gaps with no
  // listener, and a "player closed" event landing in one was lost (the app then sat on a loading page).
  const nativeHandlersRef = useRef({ onBack, onOpenDownloads, saveProgress, onSelectEpisode, resolveEpisodeTarget, upNext, season, episode, isSeries });
  useEffect(() => { nativeHandlersRef.current = { onBack, onOpenDownloads, saveProgress, onSelectEpisode, resolveEpisodeTarget, upNext, season, episode, isSeries }; });

  // Native ExoPlayer event listeners (playerClosed, progressUpdate, episode navigation, reloadRequested)
  useEffect(() => {
    if (!isNative) return;
    let disposed = false;
    let handles: PluginListenerHandle[] = [];

    const setupListeners = async () => {
      try {
        const h1 = await ExoPlayerPlugin.addListener('playerClosed', () => {
          nativeHandlersRef.current.onBack();
        });
        const h0 = await ExoPlayerPlugin.addListener('openDownloads', () => nativeHandlersRef.current.onOpenDownloads?.());
        const h2 = await ExoPlayerPlugin.addListener('progressUpdate', (e) => {
          const H = nativeHandlersRef.current;
          if (e.positionMs > 0 && e.durationMs > 0) {
            const reportedEp = H.isSeries ? parseInt(e.episode, 10) : undefined;
            H.saveProgress(
              e.positionMs,
              e.durationMs,
              reportedEp && !isNaN(reportedEp) ? reportedEp : undefined,
              // The last report of a season's final episode can arrive after the next season started.
              seasonOf(e.seasonPrefix)
            );
            // The player drops a next-episode link once it is old: renew it while the episode plays.
            const playing = e.positionMs !== lastReportedMsRef.current;
            lastReportedMsRef.current = e.positionMs;
            if (playing && reportedEp === H.episode && nextEpisodeLinkIsAging(nextSentAtRef.current, Date.now())) {
              nextSentAtRef.current = 0;
              prefetchNextRef.current(H.episode, true);
            }
          }
        });
        const h3 = await ExoPlayerPlugin.addListener('episodeSelected', (e) => {
          const H = nativeHandlersRef.current;
          const selectedNum = parseInt(e.selectedNumber || e.episode, 10);
          if (!isNaN(selectedNum) && H.onSelectEpisode) {
            H.onSelectEpisode(H.resolveEpisodeTarget(selectedNum));
          }
        });
        const h4 = await ExoPlayerPlugin.addListener('nextEpisodeRequested', (e) => {
          const H = nativeHandlersRef.current;
          const prevNum = parseInt(e.episode, 10);
          const stillThere = isNaN(prevNum) || (prevNum === H.episode && (seasonOf(e.seasonPrefix) ?? H.season) === H.season);
          // What follows the episode on screen: the next in the list, or the start of the next season.
          H.onSelectEpisode?.(stillThere && H.upNext ? H.upNext : H.resolveEpisodeTarget((isNaN(prevNum) ? H.episode : prevNum) + 1));
        });
        const h5 = await ExoPlayerPlugin.addListener('nextEpisodeStarted', (e) => {
          const H = nativeHandlersRef.current;
          const startedNum = parseInt(e.episode, 10);
          if (!isNaN(startedNum) && H.onSelectEpisode) {
            const startedSeason = seasonOf(e.seasonPrefix) ?? H.season;
            nativePrefetchStartedEpRef.current = { season: startedSeason, episode: startedNum };
            H.onSelectEpisode(H.resolveEpisodeTarget(startedNum, startedSeason));
          }
        });
        const h6 = await ExoPlayerPlugin.addListener('reloadRequested', (e) => {
          reloadResumeMsRef.current = e.positionMs > 0 ? e.positionMs : null;
          // The player wants a new stream. If it had just started a prefetched episode itself, the lookup
          // below would otherwise be skipped as "already playing" and the player would wait for nothing.
          nativePrefetchStartedEpRef.current = null;
          // The stream failed: forget it (so it is not served from the cache again),
          // skip that server, and look the title up again on the others.
          const L = latestRef.current;
          const reqEp = parseInt(e.episode, 10);
          const reqSeason = seasonOf(e.seasonPrefix) ?? L.season;
          const isPrefetched = !isNaN(reqEp) && prefetchedSourceRef.current?.episode === reqEp && prefetchedSourceRef.current.season === reqSeason;
          const failedServer = isPrefetched
            ? prefetchedSourceRef.current?.source.serverId
            : failedServerOf(sourceRef.current, L.media.mediaType === 'tv' && !isNaN(reqEp) ? { season: reqSeason, episode: reqEp } : undefined);
          const failedKey = !isNaN(reqEp) && (reqEp !== L.episode || reqSeason !== L.season)
            ? `${L.media.mediaType}|${L.media.id}|${reqSeason}|${reqEp}`
            : L.contentKey;
          const failedUrl = isPrefetched ? prefetchedSourceRef.current?.source.url : sourceRef.current?.url;
          const hasOtherLink = forgetStream({ id: L.media.id, type: L.media.mediaType, season: reqSeason, episode: !isNaN(reqEp) ? reqEp : L.episode, languageMode: L.langMode, language: L.media.language, title: L.media.title, preferredServerId: L.selectedServerId }, failedServer, failedUrl);
          if (!hasOtherLink) {
            markServerFailed(failedServer, failedKey);
            noteFailed(failedServer, { type: L.media.mediaType, id: L.media.id });
          }
          setSelectedServerId(undefined);
          setAttempt(n => n + 1);
        });
        // The player switched to one of its alternates by itself: remember the failed server (a later
        // lookup skips it) and which one now plays (a later failure is pinned on the right one).
        const h7 = await ExoPlayerPlugin.addListener('serverSwitched', (e) => {
          const L = latestRef.current;
          // The viewer's own server went over to its other address: only the one that failed is dropped.
          const sameServer = e.failedServerId === 'jellyfin' && e.failedServerId === e.serverId;
          const hasOtherLink = sameServer && forgetStream({ id: L.media.id, type: L.media.mediaType, season: L.season, episode: L.episode, languageMode: L.langMode, language: L.media.language, title: L.media.title }, e.failedServerId, sourceRef.current?.url);
          if (!hasOtherLink) {
            markServerFailed(e.failedServerId, L.contentKey);
            noteFailed(e.failedServerId, { type: L.media.mediaType, id: L.media.id });
          }
          if (sourceRef.current) sourceRef.current = { ...sourceRef.current, url: e.url, serverId: e.serverId };
        });
        // The viewer picked a server in the player's Servers tile: look the title up on that one
        // (its link is already saved) and carry on from the same position.
        const h8 = await ExoPlayerPlugin.addListener('serverSelected', (e) => {
          reloadResumeMsRef.current = e.positionMs > 0 ? e.positionMs : null;
          nativePrefetchStartedEpRef.current = null;
          const L = latestRef.current;
          rememberServerPick({ type: L.media.mediaType, id: L.media.id }, e.serverId);
          setSelectedServerId(e.serverId);
          setServerPicks(n => n + 1);
        });
        // Audio / subtitle picks are the viewer's preference from now on (next server, episode, title).
        const h9 = await ExoPlayerPlugin.addListener('trackChoice', (e) => {
          if (e.kind === 'audio') rememberAudioChoice(e.label);
          else rememberSubtitleChoice(e.label ?? null);
        });
        if (disposed) {
          [h0, h1, h2, h3, h4, h5, h6, h7, h8, h9].forEach(h => h.remove());
          return;
        }
        handles = [h0, h1, h2, h3, h4, h5, h6, h7, h8, h9];
      } catch (err) {
        console.warn('[VideoPlayer] Error setting up ExoPlayer listeners:', err);
      }
    };

    setupListeners();

    return () => {
      disposed = true;
      handles.forEach(h => h.remove());
    };
    // markServerFailed only touches refs and a setter; the handlers read everything else from refs.
  }, []);

  // Helper to prefetch the next episode for Native ExoPlayer. `renew`: the saved link has aged, so it is
  // looked up again rather than handed over a second time as if it were new.
  const prefetchNativeNextEpisode = useCallback((currentEp: number, renew = false) => {
    if (!isNative || !isSeries) return;
    const { episodes: list, followingSeason: following } = listRef.current;
    if (list.length === 0) return;
    const next = nextInSeason(list, season, currentEp) ?? following[0];
    if (!next) return;
    const nextEpNum = next.episodeNumber;
    const nextSeasonNum = next.seasonNumber;
    // Its own episode list goes along when the next episode opens another season.
    const newList = nextSeasonNum === season ? undefined : forNativePlayer(following);

    nextSentAtRef.current = 0;

    // A downloaded next episode plays from the phone.
    const saved = findCompletedDownload(media.mediaType, media.id, nextSeasonNum, nextEpNum);
    if (saved) {
      prefetchedSourceRef.current = {
        season: nextSeasonNum, episode: nextEpNum,
        source: { id: media.id, type: media.mediaType, season: nextSeasonNum, episode: nextEpNum, title: media.title, url: saved.streamUrl, format: 'hls', headers: saved.headers }
      };
      ExoPlayerPlugin.setNextEpisode({
        afterEpisode: String(currentEp),
        url: saved.streamUrl,
        title: media.title,
        episode: String(nextEpNum),
        seasonPrefix: `S${nextSeasonNum}:`,
        episodes: newList,
        referer: saved.referer,
        headers: saved.headers,
        subtitles: saved.subtitles,
        autoPlayNext: getUserPreferences().autoplayNext,
        offline: true
      }).catch(() => {});
      return;
    }

    resolveStream({ id: media.id, type: media.mediaType, season: nextSeasonNum, episode: nextEpNum, language: media.language, title: media.title, ...searchKeys, preferredServerId: selectedServerId }, { fresh: renew })
      .then(nextRes => {
        if (!nextRes?.url) return;
        prefetchedSourceRef.current = { season: nextSeasonNum, episode: nextEpNum, source: nextRes };
        nextSentAtRef.current = Date.now();
        const prefs = getUserPreferences();
        ExoPlayerPlugin.setNextEpisode({
          afterEpisode: String(currentEp),
          url: nextRes.url,
          title: media.title,
          episode: String(nextEpNum),
          seasonPrefix: `S${nextSeasonNum}:`,
          episodes: newList,
          referer: nextRes.headers?.Referer || nextRes.headers?.referer || '',
          headers: nextRes.headers,
          subtitles: subtitlesForPlayer(nextRes.subtitles, prefs.subtitleLanguage),
          isFallback: false,
          autoPlayNext: prefs.autoplayNext,
          serverId: nextRes.serverId,
          alternates: nextRes.alternates
        }).catch(() => {});
      })
      .catch(() => {});
  }, [isSeries, media.id, media.mediaType, media.title, media.language, season, selectedServerId, searchKeys]);

  useEffect(() => { prefetchNextRef.current = prefetchNativeNextEpisode; }, [prefetchNativeNextEpisode]);

  // The native player shows Next Episode on a season's last episode once it knows what follows, and
  // gets that stream ahead of time like any other next episode.
  useEffect(() => {
    if (!isNative || followingSeason.length === 0) return;
    ExoPlayerPlugin.setNextSeason({
      title: media.title,
      afterSeasonPrefix: `S${season}:`,
      seasonPrefix: `S${followingSeason[0].seasonNumber}:`,
      episode: String(followingSeason[0].episodeNumber)
    }).catch(() => {});
    // (Once this episode has its own stream; before that, its hand-off does it.)
    if (sourceRef.current && isEpisode(sourceRef.current, season, episode) && upNext === followingSeason[0]) prefetchNativeNextEpisode(episode);
  }, [followingSeason, media.title, season, episode, upNext, prefetchNativeNextEpisode]);

  // Background stream resolution
  useEffect(() => {
    let active = true;

    // If ExoPlayerActivity already transitioned to this episode via a prefetched intent,
    // don't re-trigger play(); just prefetch the episode after it.
    if (isNative && isEpisode(nativePrefetchStartedEpRef.current, season, episode)) {
      nativePrefetchStartedEpRef.current = null;
      if (prefetchedSourceRef.current && isEpisode(prefetchedSourceRef.current, season, episode)) {
        sourceRef.current = prefetchedSourceRef.current.source;
        setSource(prefetchedSourceRef.current.source);
      }
      // Into a new season its episode list is still on its way: what comes next is only known with it.
      void episodeListForHandOff(LIST_WAIT_WHILE_PLAYING_MS).then(() => { if (active) prefetchNativeNextEpisode(episode); });
      return () => { active = false; };
    }

    setLoading(true);
    setError(null);

    // A retry / server switch continues from where playback got to, not from where this episode
    // was opened (progress has been saved since).
    const startPositionMs = reloadResumeMsRef.current
      ?? (attempt > 0 ? getResumePositionMs(media.id, media.mediaType, season, episode) : initialPositionMs);
    reloadResumeMsRef.current = null;
    setStartMs(startPositionMs);

    // A downloaded copy plays offline, with no stream lookup at all.
    const download = isNative
      ? findCompletedDownload(media.mediaType, media.id, isSeries ? season : undefined, isSeries ? episode : undefined)
      : undefined;
    if (download) {
      const saved: ResolvedStream = {
        id: media.id, type: media.mediaType, season, episode, title: media.title,
        url: download.streamUrl, format: 'hls', headers: download.headers
      };
      setSource(saved);
      sourceRef.current = saved;
      setLoading(false);
      // Offline the episode list can't load: don't hold a saved copy back for it.
      void episodeListForHandOff(navigator.onLine === false ? 0 : 600).then(list => {
        if (!active) return;
        const prefs = getUserPreferences();
        openNativeExoPlayer({
          url: download.streamUrl,
          title: media.title,
          episode: isSeries ? String(episode) : '1',
          seasonPrefix: isSeries ? `S${season}:` : '',
          referer: download.referer,
          headers: download.headers,
          mode: langMode,
          subtitles: download.subtitles,
          episodes: isSeries ? list.playerEpisodes : undefined,
          startPositionMs: startPositionMs > 0 ? startPositionMs : undefined,
          autoPlayNext: prefs.autoplayNext, // the player checks that there is a next one
          offline: true
        });
        if (isSeries) prefetchNativeNextEpisode(episode);
      });
      return () => { active = false; };
    }

    // Leaving this episode (closing, picking another) cancels its lookup so its sniffers and
    // requests stop competing with the one now wanted. A re-run of this effect for the same
    // episode re-attaches to the same lookup instead (see resolveStream).
    const lookup = new AbortController();

    // The lookup has its own deadlines, but whatever happens inside it the screen must end in either a
    // stream or an error with Retry - never an endless loading page.
    withTimeout(
      resolveStream(
        { id: media.id, type: media.mediaType, season, episode, languageMode: langMode, language: media.language, title: media.title, ...searchKeys, preferredServerId: selectedServerId, exclude: failedServers() },
        { fresh: attempt > 0, signal: lookup.signal }
      ),
      LOOKUP_GUARD_MS,
      'Finding a stream took too long. Try again or pick another server.'
    )
      .then(async res => {
        if (!active) return;
        // Only direct streams are ever played. Anything else ends in the error page (with Retry /
        // Try Next Server) - it used to leave a blank screen on web and an endless spinner natively.
        if (!res?.url || res.isFallbackEmbed || (!isNative && !isDirectVideoUrl(res.url))) {
          sourceRef.current = res ?? null;
          setSource(res ?? null);
          throw new Error(NO_PLAYABLE_STREAM);
        }
        const list = await episodeListForHandOff(EPISODE_LIST_WAIT_MS);
        if (!active) return;

        setSource(res);
        sourceRef.current = res;
        setLoading(false);

        // The stream is on its way: keep asking the other providers in the background, so the Servers
        // tile gains every server that has this title (it never changes what plays).
        void discoverMoreServers(
          { id: media.id, type: media.mediaType, season, episode, languageMode: langMode, language: media.language, title: media.title, ...searchKeys },
          lookup.signal
        );

        // Quietly resolve the next two episodes so they are cached before needed.
        if (isSeries) {
          prefetchUpcomingEpisodes(
            { id: media.id, type: media.mediaType, season, languageMode: langMode, language: media.language, title: media.title, ...searchKeys, preferredServerId: selectedServerId },
            episode,
            list.episodes.map(e => e.episodeNumber),
            2
          );
        }

        // On native Android, launch native Media3 Netflix ExoPlayer
        if (isNative) {
          const prefs = getUserPreferences();
          // Preferred language, else the title's own, else the stream's default (see chooseStartAudio).
          const start = chooseStartAudio(res, prefs.audioLanguage, media.language);
          const audio = applyPreferredQuality(start, prefs.defaultQuality);
          openNativeExoPlayer({
            url: audio.url,
            title: media.title,
            art,
            episode: isSeries ? String(episode) : '1',
            seasonPrefix: isSeries ? `S${season}:` : '',
            // A language from another provider plays with that provider's headers.
            referer: (audio.headers ?? res.headers)?.Referer || (audio.headers ?? res.headers)?.referer || '',
            headers: audio.headers ?? res.headers,
            mode: langMode,
            subtitles: subtitlesForPlayer(res.subtitles, prefs.subtitleLanguage),
            streamName: res.quality,
            streamLanguages: res.languages?.join(' + '),
            preferredAudio: start.languages.join(','),
            dataSaver: prefs.dataSaver,
            defaultQuality: prefs.defaultQuality,
            qualities: audio.qualities?.map(q => ({ quality: q.quality, url: q.url })),
            audios: res.audios?.map(a => ({
              label: a.label,
              url: a.url,
              // Languages without headers of their own play with the main stream's.
              headers: a.headers ?? res.headers,
              qualities: a.qualities?.map(q => ({ quality: q.quality, url: q.url }))
            })),
            episodes: isSeries ? list.playerEpisodes : undefined,
            startPositionMs: startPositionMs > 0 ? startPositionMs : undefined,
            isFallback: false,
            autoPlayNext: prefs.autoplayNext, // the player checks that there is a next one
            serverId: res.serverId,
            alternates: res.alternates,
            servers: serversFor(media.id, media.mediaType, media.language, season, episode, langMode, res.serverId)
          });
          if (isSeries) prefetchNativeNextEpisode(episode);
        }
      })
      .catch(err => {
        if (!active || lookup.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Failed to resolve streaming data.';
        // What every provider did for this title in the last minutes (from the timing log).
        const since = Date.now() - 3 * 60_000;
        const outcomes = getTimings()
          .filter(t => t.titleId === media.id && t.at >= since && t.phase === 'extract')
          .map(t => `${t.serverId}:${t.outcome}:${t.ms}ms`);
        reportError('provider', message, {
          title: media.title, id: media.id, type: media.mediaType, season: isSeries ? season : undefined,
          episode: isSeries ? episode : undefined, language: media.language, mode: langMode,
          failedServers: failedServers(), outcomes
        });
        setLoading(false);
        setError(message);
        if (isNative) {
          ExoPlayerPlugin.fail({ message: playbackProblem(message, isOnline()).text }).catch(() => {});
        }
      });

    return () => {
      active = false;
      lookup.abort();
    };
  }, [
    media.id,
    media.mediaType,
    media.language,
    season,
    episode,
    attempt,
    isSeries,
    media.title,
    art,
    initialPositionMs,
    prefetchNativeNextEpisode,
    episodeListForHandOff,
    langMode,
    selectedServerId,
    serverPicks,
    searchKeys
  ]);

  const handleNextEpisode = () => {
    if (upNext) onSelectEpisode?.(upNext);
  };

  const webSource = useMemo<StreamSource | null>(() => {
    if (!source || !isDirectVideoUrl(source.url)) return null;
    const prefs = getUserPreferences();
    const start = chooseStartAudio(source, prefs.audioLanguage, media.language);
    const audio = applyPreferredQuality(start, prefs.defaultQuality);
    return {
      streamUrl: audio.url,
      quality: source.quality ?? '1080p',
      qualities: audio.qualities || source.qualities,
      audios: source.audios,
      referer: source.headers?.Referer ?? '',
      headers: source.headers,
      subtitles: subtitlesForPlayer(source.subtitles, prefs.subtitleLanguage),
      preferredAudio: start.languages.join(','),
      maxHeight: maxHeightFor(prefs.defaultQuality, prefs.dataSaver, isMeteredConnection())
    };
  }, [source, media.language]);

  // The Servers tile: everything the lookup found for this title (saved with it), the playing one marked.
  // `source` changes whenever a lookup saves new links, so it is a dependency although only its server is read.
  const webServers = useMemo(
    () => (source && serversVersion >= 0 ? serversFor(media.id, media.mediaType, media.language, season, episode, langMode, source.serverId) : []),
    [source, serversVersion, media.id, media.mediaType, media.language, season, episode, langMode]
  );

  // Servers found while the stream plays: the web tile re-reads its list, the native player is sent it.
  useEffect(() => {
    return onServersChanged({ id: media.id, type: media.mediaType, season, episode, languageMode: langMode, language: media.language }, () => {
      setServersVersion(v => v + 1);
      if (isNative) {
        const servers = serversFor(media.id, media.mediaType, media.language, season, episode, langMode, sourceRef.current?.serverId);
        ExoPlayerPlugin.updateServers({ servers }).catch(() => {});
      }
    });
  }, [media.id, media.mediaType, media.language, season, episode, langMode]);

  const webEpisodes = useMemo<PlayerEpisode[]>(
    () => episodes.map(e => ({ id: String(e.id), number: String(e.episodeNumber), title: e.name, synopsis: e.overview || undefined, thumbnail: e.still || undefined })),
    [episodes]
  );
  const currentWebEpisode = webEpisodes.find(e => e.number === String(episode));

  // Error View
  if (error) {
    const problem = playbackProblem(error, isOnline());
    const completed = findCompletedDownload(media.mediaType, media.id, isSeries ? season : undefined, isSeries ? episode : undefined);

    const playOffline = () => {
      if (!completed) return;
      if (isNative) {
        openNativeExoPlayer({
          url: completed.streamUrl,
          title: media.title,
          episode: isSeries ? String(episode) : '1',
          seasonPrefix: isSeries ? `S${season}:` : '',
          referer: completed.referer,
          headers: completed.headers,
          subtitles: completed.subtitles.map(s => ({ src: s.src, label: s.label, default: s.default })),
          isFallback: false,
          offline: true
        });
      } else {
        setSource({
          id: media.id,
          type: media.mediaType,
          url: completed.streamUrl,
          format: 'hls',
          isFallbackEmbed: false,
          serverId: 'offline',
          serverName: 'Downloaded'
        });
        setError(null);
      }
    };

    const lookAgain = () => {
      setError(null);
      setLoading(true);
      setAttempt(n => n + 1);
    };
    return (
      <PlayerMessage text={problem.text} onBack={onBack} art={art}>
        {completed && <PlayerPill first onClick={playOffline}>Play the download</PlayerPill>}
        {!completed && problem.offline && <PlayerPill first onClick={() => { onOpenDownloads?.(); onBack(); }}>Open Downloads</PlayerPill>}
        <PlayerPill first={!completed && !problem.offline} onClick={lookAgain}>Try again</PlayerPill>
        {!problem.offline && (
          <PlayerPill onClick={() => { markServerFailed(source?.serverId); setSelectedServerId(undefined); lookAgain(); }}>
            Try another server
          </PlayerPill>
        )}
      </PlayerMessage>
    );
  }

  // Looking the stream up: the title's backdrop with what is happening (see StreamLoading).
  if (loading || !source) {
    const epName = isSeries ? episodes.find(e => e.episodeNumber === episode)?.name : undefined;
    return (
      <StreamLoading
        key={`${season}:${episode}:${attempt}`}
        title={media.title}
        subtitle={isSeries ? [`S${season}`, `E${episode}`, epName].filter(Boolean).join(' · ') : undefined}
        backdrop={media.backdrop || media.poster}
        onBack={onBack}
      />
    );
  }

  // The native player is open on top: a plain black page underneath.
  if (isNative) {
    return (
      <div style={{ position: 'fixed', inset: 0, backgroundColor: '#000000', zIndex: 9999 }}>
        <button onClick={onBack} className="interactive nf-icon-btn" aria-label="Back" style={{ position: 'absolute', top: 'calc(16px + var(--safe-top))', left: '16px', zIndex: 10 }}>
          <ArrowLeft size={28} color="#fff" />
        </button>
      </div>
    );
  }

  // Direct HLS / MP4 Media Stream Mode for Web
  if (webSource) {
    return (
      <React.Suspense fallback={<div style={{ position: 'fixed', inset: 0, backgroundColor: '#000000', zIndex: 9999 }} />}>
      <WebPlayer
        streamSource={webSource}
        title={media.title}
        episode={isSeries ? currentWebEpisode ?? { id: String(episode), number: String(episode) } : undefined}
        episodeList={isSeries ? webEpisodes : undefined}
        initialTime={startMs > 0 ? startMs / 1000 : 0}
        onBack={onBack}
        hasNextEpisode={hasNextEpisode}
        onNextEpisode={handleNextEpisode}
        onSelectEpisode={ep => {
          const target = episodes.find(e => String(e.episodeNumber) === ep.number);
          if (target) onSelectEpisode?.(target);
        }}
        onProgressUpdate={(time, dur) => saveProgress(time * 1000, dur * 1000)}
        servers={webServers}
        onSelectServer={(serverId, positionSec) => {
          if (serverId === source?.serverId) return;
          reloadResumeMsRef.current = positionSec > 0 ? Math.round(positionSec * 1000) : null;
          rememberServerPick(show, serverId);
          setSelectedServerId(serverId);
        }}
        onFailover={() => {
          if (source?.serverId) { markServerFailed(source.serverId); noteFailed(source.serverId); }
          setAttempt(n => n + 1);
        }}
      />
      </React.Suspense>
    );
  }

  // Only direct streams are ever played; the lookup turns anything else into the error page above.
  return null;
};
