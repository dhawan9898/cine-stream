// WebPlayer.tsx - Browser (hls.js) twin of the native ExoPlayer screen. Same Netflix-style
// chrome as AniStream's player; the Android app uses the native player instead.
import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { retryLoad } from '../services/playerRecovery.ts';
import Hls from 'hls.js';
import { RotateCcw, RotateCw, Volume2, VolumeX, Loader2, LockOpen } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { getUserPreferences } from '../services/historyService.ts';
import { audioChoices, capLevelIndex, levelChoices, preferredAudioTrack, type AudioChoice, type QualityChoice } from '../services/trackMenus.ts';
import { healthLabel, type ServerOption } from '../providers/index.ts';
import { rememberAudioChoice, rememberSubtitleChoice } from '../services/playerChoices.ts';
import { PlayerControls, CornerPills } from 'streamkit/player/PlayerControls.tsx';
import { SidePanel, PanelRow, PanelHeading } from 'streamkit/player/SidePanel.tsx';
import { SpeedPanel, EpisodePanel, MorePanel } from 'streamkit/player/PlayerPanels.tsx';
import { PlayerMessage, PlayerPill } from 'streamkit/player/PlayerMessage.tsx';
import { CANT_PLAY_TEXT, OFFLINE_TEXT, isOnline } from 'streamkit/player/playbackProblem.ts';
import { getShowSpeed, saveShowSpeed } from 'streamkit/player/showSpeed.ts';
import { useSleepTimer } from 'streamkit/player/useSleepTimer.ts';
import { playerSleep, SLEEP_END } from 'streamkit/player/sleepTimer.ts';

export interface SubtitleTrack {
  src: string;
  label: string;
  default?: boolean;
}

// Chapter interval in seconds, e.g. { start: 85, end: 175 }.
export interface SkipInterval {
  start: number;
  end: number;
}

export interface StreamSource {
  streamUrl: string;
  quality: string;
  subtitles: SubtitleTrack[];
  referer: string;
  headers?: Record<string, string>;
  qualities?: { quality: string; url: string }[];
  audios?: { label: string; url: string; qualities?: { quality: string; url: string }[] }[];
  isFallback?: boolean;
  intro?: SkipInterval;
  outro?: SkipInterval;
  spriteVtt?: string;
  /** Language code ("te", "en") of the in-stream audio track to start on, when the stream has several. */
  preferredAudio?: string;
  /** Tallest rendition adaptive playback may pick (Default Quality / Data Saver); 0 or absent: no cap. */
  maxHeight?: number;
}

// One entry of the in-player episode list (the current season, for a series).
export interface EpisodeItem {
  id: string;
  number: string;
  title?: string;
  synopsis?: string;
  thumbnail?: string;
}

const resolvePlayableUrl = (url?: string, _referer?: string): string => {
  return url || '';
};

// VOD episodes, not a live broadcast - lowLatencyMode trims buffers to chase
// the live edge, which only makes stalls more likely here. A bigger forward
// buffer instead gives real cushion against network hiccups, while the back
// buffer is capped so a long binge doesn't keep hundreds of MB of already-
// watched segments in memory.
function createHls(referer: string): Hls {
  return new Hls({
    enableWorker: false,
    backBufferLength: 30,
    maxBufferLength: 60,
    maxMaxBufferLength: 120,
    maxBufferSize: 120 * 1000 * 1000,
    // Loader-level retries for manifests/segments before a fatal error is
    // even raised - covers the common single dropped request.
    fragLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 10000,
        maxLoadTimeMs: 60000,
        timeoutRetry: { maxNumRetry: 3, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 }
      }
    },
    xhrSetup: (xhr) => {
      try {
        if (referer && Capacitor.isNativePlatform()) {
          xhr.setRequestHeader('Referer', referer);
        }
      } catch {}
    }
  });
}

function defaultSubtitleLabel(subtitles: StreamSource['subtitles']): string | null {
  return subtitles.find(s => s.default)?.label ?? subtitles[0]?.label ?? null;
}

// Fatal hls.js network errors are retried this many times with exponential
// backoff (1s, 2s, 4s) before the stream is declared dead.
const MAX_NETWORK_RETRIES = 3;
// How often playback position is persisted while playing (it's also saved
// on pause, on episode change and when the player closes).
const PROGRESS_SAVE_INTERVAL_MS = 5000;

interface WebPlayerProps {
  streamSource: StreamSource;
  title: string;
  // Movies have no episode.
  episode?: EpisodeItem;
  onBack: () => void;
  onNextEpisode?: () => void;
  hasNextEpisode?: boolean;
  // Reported every few seconds while playing, on pause, and one final time
  // when the stream changes or the player closes. `streamUrl` is the URL
  // the <video> was actually playing, so the caller can drop reports that
  // belong to a stream it has already moved on from.
  onProgressUpdate?: (currentTime: number, duration: number, streamUrl: string) => void;
  initialTime?: number;
  episodeList?: EpisodeItem[];
  onSelectEpisode?: (ep: EpisodeItem) => void;
  onFailover?: () => void;
  /** Servers that returned a stream for this title (omitted or empty: no Servers tile). */
  servers?: ServerOption[];
  /** The viewer picked a server; the second argument is where playback was, in seconds. */
  onSelectServer?: (serverId: string, positionSec: number) => void;
}

// Netflix-style post-play: the "Next Episode" button fills up over this many
// seconds of playback, then advances (when autoplay is on).
const NEXT_EPISODE_COUNTDOWN_SECS = 10;
// Without an outro marker, post-play appears this close to the end.
const POST_PLAY_THRESHOLD_SECS = 20;

type Panel = 'audio' | 'quality' | 'servers' | 'speed' | 'episodes' | 'more' | 'sleep';

export const WebPlayer: React.FC<WebPlayerProps> = ({
  streamSource,
  title: animeTitle,
  episode,
  onBack,
  onNextEpisode,
  hasNextEpisode,
  onProgressUpdate,
  initialTime = 0,
  episodeList,
  onSelectEpisode,
  onFailover,
  servers,
  onSelectServer
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hideControlsTimer = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; x: number }>({ time: 0, x: 0 });

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isBuffering, setIsBuffering] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [buffered, setBuffered] = useState<number>(0);
  const [showControls, setShowControls] = useState<boolean>(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [selectedQuality, setSelectedQuality] = useState<string>(streamSource.quality || '1080p');
  const [selectedAudio, setSelectedAudio] = useState<string | null>(() =>
    (streamSource.audios?.find(a => a.url === streamSource.streamUrl) ?? streamSource.audios?.[0])?.label ?? null);
  const [panel, setPanel] = useState<Panel | null>(null);
  // Renditions and languages inside the HLS playlist itself (when the source gave one URL for all).
  const [hlsLevels, setHlsLevels] = useState<QualityChoice[]>([]);
  const [hlsLevel, setHlsLevel] = useState<number>(-1);
  const [hlsAudios, setHlsAudios] = useState<AudioChoice[]>([]);
  const [hlsAudio, setHlsAudio] = useState<number>(-1);
  // The speed picked for this show last time.
  const [playbackRate, setPlaybackRate] = useState<number>(() => getShowSpeed(animeTitle));
  const sleep = useSleepTimer(videoRef);
  const [isLocked, setIsLocked] = useState<boolean>(false);
  const [showUnlock, setShowUnlock] = useState<boolean>(false);
  const unlockTimerRef = useRef<number | null>(null);
  // Post-play ("Next Episode" countdown): null while hidden, otherwise 0..1.
  const [postPlayProgress, setPostPlayProgress] = useState<number | null>(null);
  const [inOutro, setInOutro] = useState<boolean>(false);
  const postPlayStartRef = useRef<number | null>(null);
  const postPlayDismissedRef = useRef<boolean>(false);
  const advancedRef = useRef<boolean>(false);
  const [volumeIndicator, setVolumeIndicator] = useState<number | null>(null);
  const dragStartYRef = useRef<number | null>(null);
  const dragStartVolumeRef = useRef<number>(1);
  const isDraggingVolumeRef = useRef<boolean>(false);
  const suppressNextTapRef = useRef<boolean>(false);
  const volumeIndicatorTimerRef = useRef<number | null>(null);
  const [activeSubtitle, setActiveSubtitle] = useState<string | null>(
    () => defaultSubtitleLabel(streamSource.subtitles)
  );
  const [showSkipIntro, setShowSkipIntro] = useState<boolean>(false);
  const [skippedIntroToast, setSkippedIntroToast] = useState<boolean>(false);
  const [showSkipOutro, setShowSkipOutro] = useState<boolean>(false);
  const [doubleTapFeedback, setDoubleTapFeedback] = useState<'left' | 'right' | null>(null);
  const [videoTrackWarning, setVideoTrackWarning] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [autoSkipIntro] = useState<boolean>(false);
  const [autoPlayNext] = useState<boolean>(() => getUserPreferences().autoplayNext);
  const [introInterval, setIntroInterval] = useState<SkipInterval | null>(streamSource.intro ?? null);
  const [outroInterval, setOutroInterval] = useState<SkipInterval | null>(streamSource.outro ?? null);
  const autoSkippedRef = useRef<boolean>(false);
  const introLookupRef = useRef<string | null>(null);
  // Which stream `duration` currently belongs to - see the AniSkip effect.
  const durationUrlRef = useRef<string | null>(null);
  // Bumped by the error dialog's Retry button to rebuild the stream.
  const [reloadToken, setReloadToken] = useState<number>(0);
  const resumeAtRef = useRef<number | null>(null);
  // Last known position/duration and the URL they belong to, for progress
  // reports and for resuming after a retry.
  const lastPositionRef = useRef<number>(0);
  const lastDurationRef = useRef<number>(0);
  const loadedUrlRef = useRef<string>('');
  const lastProgressSaveRef = useRef<number>(0);
  const onProgressUpdateRef = useRef(onProgressUpdate);
  // Layout effect so the ref is current before the stream effect below
  // captures it for a new stream.
  useLayoutEffect(() => {
    onProgressUpdateRef.current = onProgressUpdate;
  }, [onProgressUpdate]);

  // Every short-lived UI timeout goes through here so none can fire (and
  // set state) after the player has closed.
  const pendingTimeouts = useRef<Set<number>>(new Set());
  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      pendingTimeouts.current.delete(id);
      fn();
    }, ms);
    pendingTimeouts.current.add(id);
    return id;
  }, []);

  useEffect(() => {
    const timeouts = pendingTimeouts.current;
    return () => {
      timeouts.forEach(id => window.clearTimeout(id));
      timeouts.clear();
      if (hideControlsTimer.current) window.clearTimeout(hideControlsTimer.current);
      if (unlockTimerRef.current) window.clearTimeout(unlockTimerRef.current);
      if (volumeIndicatorTimerRef.current) window.clearTimeout(volumeIndicatorTimerRef.current);
    };
  }, []);

  // Keep the screen awake while playing (Screen Wake Lock API, where the
  // browser/WebView has it). The lock is dropped automatically when the
  // page is hidden, so it's re-requested when the page becomes visible.
  useEffect(() => {
    type WakeLockSentinelLike = { release: () => Promise<void> };
    const wakeLock = (navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    }).wakeLock;
    if (!isPlaying || !wakeLock) return;
    let sentinel: WakeLockSentinelLike | null = null;
    let active = true;
    const acquire = () => {
      if (document.visibilityState !== 'visible') return;
      wakeLock.request('screen')
        .then(lock => {
          if (active) sentinel = lock;
          else lock.release().catch(() => undefined);
        })
        .catch(() => undefined);
    };
    acquire();
    document.addEventListener('visibilitychange', acquire);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', acquire);
      sentinel?.release().catch(() => undefined);
    };
  }, [isPlaying]);

  // The fullscreen state must follow the browser: the system back gesture
  // or Esc leaves fullscreen without going through our toggle.
  useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const reportProgress = useCallback((force: boolean) => {
    const url = loadedUrlRef.current;
    const duration = lastDurationRef.current;
    if (!url || !(duration > 0)) return;
    const now = Date.now();
    if (!force && now - lastProgressSaveRef.current < PROGRESS_SAVE_INTERVAL_MS) return;
    lastProgressSaveRef.current = now;
    onProgressUpdateRef.current?.(lastPositionRef.current, duration, url);
  }, []);

  // A new episode/stream means a fresh intro/outro to (maybe) look up and auto-skip.
  // Per-stream state is reset during render (React's "adjust state when a prop changes"
  // pattern) so the first frame of a new episode never shows the previous one's values.
  const [resetFor, setResetFor] = useState(streamSource);
  if (resetFor.streamUrl !== streamSource.streamUrl || resetFor.quality !== streamSource.quality
    || resetFor.subtitles !== streamSource.subtitles || resetFor.intro !== streamSource.intro
    || resetFor.outro !== streamSource.outro) {
    setResetFor(streamSource);
    setHlsLevels([]);
    setHlsLevel(-1);
    setHlsAudios([]);
    setHlsAudio(-1);
    setDuration(0);
    setCurrentTime(0);
    setBuffered(0);
    setPostPlayProgress(null);
    setInOutro(false);
    setShowSkipIntro(false);
    setShowSkipOutro(false);
    // Markers from the stream's own sources payload (HiAnime-style) are
    // known up front; AniSkip below only fills in whichever half is missing.
    setIntroInterval(streamSource.intro ?? null);
    setOutroInterval(streamSource.outro ?? null);
    setSelectedQuality(streamSource.quality || '1080p');
    setActiveSubtitle(defaultSubtitleLabel(streamSource.subtitles));
  }
  useEffect(() => {
    autoSkippedRef.current = false;
    introLookupRef.current = null;
    // The previous episode's duration/position must not leak into this one
    // (it used to be sent to AniSkip as this episode's length).
    durationUrlRef.current = null;
    postPlayStartRef.current = null;
    postPlayDismissedRef.current = false;
    advancedRef.current = false;
  }, [streamSource.streamUrl, streamSource.quality, streamSource.subtitles, streamSource.intro, streamSource.outro]);

  // Keep the browser's native text tracks in sync with the chosen caption
  // label - selecting a caption in the menu only updates state, so without
  // this the video would keep whatever track was 'showing' by default.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      const label = streamSource.subtitles[i]?.label;
      tracks[i].mode = label && label === activeSubtitle ? 'showing' : 'disabled';
    }
  }, [activeSubtitle, streamSource.subtitles]);

  // load() resets the speed to the default one, so both are set.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.defaultPlaybackRate = playbackRate;
    video.playbackRate = playbackRate;
  }, [playbackRate]);

  // Initialize Hls / Video stream
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const streamUrl = resolvePlayableUrl(streamSource.streamUrl, streamSource.referer);
    const referer = streamSource.referer || '';
    // A Retry resumes where playback stopped rather than at initialTime.
    const startAt = resumeAtRef.current ?? initialTime;
    resumeAtRef.current = null;
    let disposed = false;
    let retryTimer: number | null = null;

    loadedUrlRef.current = streamUrl;
    lastPositionRef.current = startAt;
    lastDurationRef.current = 0;
    lastProgressSaveRef.current = Date.now();
    // Captured now so the final report in the cleanup goes to the handler
    // that belongs to this stream, even after the parent re-rendered with
    // the next episode.
    const reportFinal = onProgressUpdateRef.current;

    setVideoTrackWarning(null);
    setStreamError(null);
    setIsBuffering(true);

    // Only surface no-video-track warning if playback has been running for a few seconds
    // with continuous 0x0 video dimensions (to avoid false alarms during initial frame decoding)
    const checkVideoTrack = () => {
      if (video.videoWidth === 0 && video.videoHeight === 0 && !video.paused && video.currentTime > 2) {
        console.warn('[VideoPlayer] Playback has no video track (videoWidth/videoHeight are 0). streamUrl:', streamUrl);
        setVideoTrackWarning('No video track in this stream (audio only or unsupported codec).');
      } else if (video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoTrackWarning(null);
      }
    };
    video.addEventListener('timeupdate', checkVideoTrack);

    // "waiting" fires whenever playback stalls for lack of data - whether
    // that's the very first load or a mid-episode network hiccup - and
    // "playing"/"canplay" fire the instant it can resume, so a spinner tied
    // to these always reflects "is it actually stuck right now".
    const handleWaiting = () => setIsBuffering(true);
    const handleResumed = () => setIsBuffering(false);
    video.addEventListener('waiting', handleWaiting);
    video.addEventListener('playing', handleResumed);
    video.addEventListener('canplay', handleResumed);

    const startPlayback = () => {
      if (disposed) return;
      if (startAt > 0) video.currentTime = startAt;
      video.play()
        .then(() => { if (!disposed) setIsPlaying(true); })
        .catch(() => { if (!disposed) setIsPlaying(false); });
    };

    const failStream = (message: string) => {
      if (disposed) return;
      advancedRef.current = false;
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      setIsPlaying(false);
      setIsBuffering(false);
      setStreamError(message);
    };

    const isMp4 = streamUrl.toLowerCase().split('?')[0].endsWith('.mp4');
    const nativeHls = !Hls.isSupported() && !!video.canPlayType('application/vnd.apple.mpegurl');

    if (isMp4 || nativeHls) {
      // Direct file, or native HLS (Safari/iOS WebView). The listener is
      // removed in the cleanup - it used to stay attached, so after an
      // episode switch the old one seeked the new episode to the old
      // resume point.
      video.addEventListener('loadedmetadata', startPlayback, { once: true });
      video.src = streamUrl;
      video.load();
    } else if (Hls.isSupported()) {
      const hls = createHls(referer);
      hlsRef.current = hls;
      let networkRetries = 0;
      let mediaRecoveries = 0;

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (data.levels.length > 0 && data.levels.every(l => !l.videoCodec && !l.width)) {
          setVideoTrackWarning('No video track in this stream (audio only or unsupported codec).');
        }
        // Default Quality / Data Saver: adaptive playback stays at or under the allowed height.
        hls.autoLevelCapping = capLevelIndex(data.levels, streamSource.maxHeight ?? 0);
        setHlsLevels(levelChoices(data.levels));
        setHlsLevel(-1);
        startPlayback();
      });

      // Languages carried inside the playlist: start on the preferred one, list them under Audio.
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_event, data) => {
        if (disposed) return;
        setHlsAudios(audioChoices(data.audioTracks));
        const wanted = preferredAudioTrack(data.audioTracks, streamSource.preferredAudio);
        if (wanted >= 0 && wanted !== hls.audioTrack) hls.audioTrack = wanted;
        setHlsAudio(wanted >= 0 ? wanted : hls.audioTrack);
      });
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
        if (!disposed) setHlsAudio(data.id);
      });

      // Healthy again - a later hiccup gets the full retry budget.
      hls.on(Hls.Events.FRAG_LOADED, () => {
        networkRetries = 0;
        mediaRecoveries = 0;
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        console.warn('[VideoPlayer] hls.js error:', data.type, data.details, 'fatal:', data.fatal);
        if (!data.fatal || disposed) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < MAX_NETWORK_RETRIES) {
          const delay = 1000 * 2 ** networkRetries;
          networkRetries++;
          setIsBuffering(true);
          retryTimer = window.setTimeout(() => {
            if (!disposed) retryLoad(hls, streamUrl, video.currentTime);
          }, delay);
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
          // Decoder/buffer hiccup: first try a plain MSE recovery, then the
          // audio-codec swap hls.js documents for mismatched AAC signalling.
          mediaRecoveries++;
          if (mediaRecoveries === 2) hls.swapAudioCodec();
          hls.recoverMediaError();
        } else {
          console.warn('[VideoPlayer] HLS stream unrecoverable');
          failStream('This stream failed to load.');
        }
      });

      hls.loadSource(streamUrl);
      hls.attachMedia(video);
    } else {
      failStream("This device can't play this stream format.");
    }

    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      video.removeEventListener('timeupdate', checkVideoTrack);
      video.removeEventListener('waiting', handleWaiting);
      video.removeEventListener('playing', handleResumed);
      video.removeEventListener('canplay', handleResumed);
      video.removeEventListener('loadedmetadata', startPlayback);
      // Final position of this stream, before anything is torn down.
      if (lastDurationRef.current > 0) {
        reportFinal?.(lastPositionRef.current, lastDurationRef.current, streamUrl);
      }
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      // Detach the source so the element really stops downloading/decoding
      // (a bare unmount can keep the connection alive until GC).
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [streamSource.streamUrl, streamSource.referer, streamSource.maxHeight, streamSource.preferredAudio, initialTime, reloadToken]);

  const retryStream = () => {
    advancedRef.current = false;
    resumeAtRef.current = lastPositionRef.current;
    setStreamError(null);
    setReloadToken(t => t + 1);
  };

  const tryAnotherServer = () => {
    advancedRef.current = false;
    setStreamError(null);
    onFailover?.();
  };

  // Controls auto-hide logic
  const resetControlsTimer = useCallback(() => {
    setShowControls(true);
    if (hideControlsTimer.current) {
      window.clearTimeout(hideControlsTimer.current);
    }
    if (isPlaying) {
      hideControlsTimer.current = window.setTimeout(() => {
        setShowControls(false);
      }, 3500);
    }
  }, [isPlaying]);

  // Controls fade out on their own once playback actually starts (not only
  // after the first tap), and come back and stay while paused.
  useEffect(() => {
    if (hideControlsTimer.current) window.clearTimeout(hideControlsTimer.current);
    if (isPlaying) {
      hideControlsTimer.current = window.setTimeout(() => setShowControls(false), 3500);
    }
  }, [isPlaying]);

  const changeSpeed = (rate: number) => {
    setPlaybackRate(rate);
    saveShowSpeed(animeTitle, rate);
  };

  const lockScreen = () => {
    setIsLocked(true);
    setShowControls(false);
    setPanel(null);
  };

  // The controls come back with the focus that returns to them.
  const closePanel = useCallback(() => {
    setPanel(null);
    resetControlsTimer();
  }, [resetControlsTimer]);

  const unlockScreen = () => {
    setIsLocked(false);
    setShowUnlock(false);
    if (unlockTimerRef.current) window.clearTimeout(unlockTimerRef.current);
    resetControlsTimer();
  };

  const playNextEpisode = () => {
    if (!onNextEpisode || advancedRef.current) return;
    advancedRef.current = true;
    setIsBuffering(true);
    onNextEpisode();
    // If the next episode never started (lookup failed), the button works again.
    later(() => {
      advancedRef.current = false;
    }, 6000);
  };

  const dismissPostPlay = () => {
    postPlayDismissedRef.current = true;
    setPostPlayProgress(null);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      sleep.beforePlay();
      // play() rejects when interrupted or blocked by autoplay policy -
      // onPlay/onPause keep isPlaying in sync with what really happened.
      video.play().catch(() => setIsPlaying(false));
    } else {
      video.pause();
      setIsPlaying(false);
    }
    resetControlsTimer();
  };

  const seekBy = (seconds: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = Math.max(0, Math.min(video.currentTime + seconds, video.duration || 0));
    resetControlsTimer();
  };

  // Seeks to an absolute timestamp, clamped to the known duration (falls
  // back to just clamping at 0 if duration isn't known yet).
  const seekTo = (seconds: number) => {
    const video = videoRef.current;
    if (!video) return;
    const max = video.duration && isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.max(0, Math.min(seconds, max));
  };

  const skipIntro = () => {
    if (!introInterval) return;
    seekTo(introInterval.end);
    setShowSkipIntro(false);
    resetControlsTimer();
  };

  const skipOutro = () => {
    if (!outroInterval) return;
    seekTo(outroInterval.end);
    setShowSkipOutro(false);
    resetControlsTimer();
  };

  // Switches to a different quality rendition, preserving playback position
  // and play/pause state. Works whether the current/new source is HLS or a
  // direct MP4 (the two are not always the same across qualities).
  const switchQuality = (item: { quality: string; url: string }) => {
    const video = videoRef.current;
    if (!video || !item.url) return;

    setSelectedQuality(item.quality);

    const prevTime = video.currentTime;
    const wasPlaying = !video.paused;
    const newUrl = resolvePlayableUrl(item.url, streamSource.referer);
    const isNewMp4 = newUrl.includes('.mp4') || !newUrl.includes('.m3u8');

    const resume = () => {
      video.currentTime = prevTime;
      video.playbackRate = playbackRate;
      if (wasPlaying) video.play().catch(() => {});
    };

    if (isNewMp4) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      video.src = newUrl;
      video.addEventListener('loadedmetadata', resume, { once: true });
      video.load();
    } else if (hlsRef.current) {
      hlsRef.current.loadSource(newUrl);
      hlsRef.current.once(Hls.Events.MANIFEST_PARSED, resume);
    } else if (Hls.isSupported()) {
      const hls = createHls(streamSource.referer);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) {
          setIsPlaying(false);
          setStreamError('This quality failed to load.');
        }
      });
      hls.loadSource(newUrl);
      hls.attachMedia(video);
      hlsRef.current = hls;
      hls.once(Hls.Events.MANIFEST_PARSED, resume);
    } else {
      video.src = newUrl;
      video.addEventListener('loadedmetadata', resume, { once: true });
    }
  };

  // A rendition of the playing HLS stream (-1: adaptive, under the Default Quality cap). A picked one
  // plays as is, like a pick in the native player's menu.
  const selectHlsLevel = (level: number) => {
    const hls = hlsRef.current;
    if (!hls) return;
    hls.currentLevel = level;
    setHlsLevel(level);
  };

  const selectHlsAudio = (index: number) => {
    const hls = hlsRef.current;
    if (!hls) return;
    hls.audioTrack = index;
    setHlsAudio(index);
    rememberAudioChoice(hlsAudios.find(a => a.index === index)?.label);
  };

  const switchAudio = (audioItem: { label: string; url: string; qualities?: { quality: string; url: string }[] }) => {
    const video = videoRef.current;
    if (!video || !audioItem.url) return;

    setSelectedAudio(audioItem.label);
    rememberAudioChoice(audioItem.label);
    const prevTime = video.currentTime;
    const wasPlaying = !video.paused;
    const newUrl = resolvePlayableUrl(audioItem.url, streamSource.referer);
    const isNewMp4 = newUrl.includes('.mp4') || !newUrl.includes('.m3u8');

    const resume = () => {
      video.currentTime = prevTime;
      video.playbackRate = playbackRate;
      if (wasPlaying) video.play().catch(() => {});
    };

    if (isNewMp4) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      video.src = newUrl;
      video.addEventListener('loadedmetadata', resume, { once: true });
      video.load();
    } else if (hlsRef.current) {
      hlsRef.current.loadSource(newUrl);
      hlsRef.current.once(Hls.Events.MANIFEST_PARSED, resume);
    } else if (Hls.isSupported()) {
      const hls = createHls(streamSource.referer);
      hls.loadSource(newUrl);
      hls.attachMedia(video);
      hlsRef.current = hls;
      hls.once(Hls.Events.MANIFEST_PARSED, resume);
    } else {
      video.src = newUrl;
      video.addEventListener('loadedmetadata', resume, { once: true });
    }
  };

  // Double tap to seek (left side: -10s, right side: +10s)
  const handleTap = (e: React.MouseEvent<HTMLDivElement>) => {
    // A volume-swipe gesture just ended on this same touch sequence - the
    // browser still fires a click after touchend, which would otherwise
    // toggle the controls or register as a tap right after dragging.
    if (suppressNextTapRef.current) {
      suppressNextTapRef.current = false;
      return;
    }

    // Locked: taps only reveal the unlock button, nothing else reacts.
    if (isLocked) {
      setShowUnlock(true);
      if (unlockTimerRef.current) window.clearTimeout(unlockTimerRef.current);
      unlockTimerRef.current = window.setTimeout(() => setShowUnlock(false), 3000);
      return;
    }

    const now = Date.now();
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const width = rect.width;

    if (now - lastTapRef.current.time < 300) {
      // Double tap detected
      if (x < width * 0.4) {
        seekBy(-10);
        setDoubleTapFeedback('left');
        later(() => setDoubleTapFeedback(null), 600);
      } else if (x > width * 0.6) {
        seekBy(10);
        setDoubleTapFeedback('right');
        later(() => setDoubleTapFeedback(null), 600);
      }
    } else {
      // Single tap toggle controls
      setShowControls(prev => !prev);
      resetControlsTimer();
    }
    lastTapRef.current = { time: now, x };
  };

  // Vertical swipe on the right half of the screen adjusts volume (Netflix/
  // native-player-style gesture). Requires a real drag past a small jitter
  // threshold before it takes over, so it never eats an ordinary tap.
  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    const touch = e.touches[0];
    const rect = e.currentTarget.getBoundingClientRect();
    const x = touch.clientX - rect.left;
    if (isLocked || x < rect.width * 0.5) {
      dragStartYRef.current = null;
      return;
    }
    dragStartYRef.current = touch.clientY;
    dragStartVolumeRef.current = videoRef.current?.volume ?? 1;
    isDraggingVolumeRef.current = false;
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null) return;
    const touch = e.touches[0];
    const deltaY = dragStartYRef.current - touch.clientY;
    const rect = e.currentTarget.getBoundingClientRect();

    if (!isDraggingVolumeRef.current) {
      if (Math.abs(deltaY) < 12) return; // jitter guard
      isDraggingVolumeRef.current = true;
    }

    const video = videoRef.current;
    if (!video) return;
    const newVolume = Math.max(0, Math.min(1, dragStartVolumeRef.current + deltaY / rect.height));
    video.volume = newVolume;
    video.muted = newVolume === 0;
    setVolumeIndicator(Math.round(newVolume * 100));
    if (volumeIndicatorTimerRef.current) window.clearTimeout(volumeIndicatorTimerRef.current);
  };

  const handleTouchEnd = () => {
    dragStartYRef.current = null;
    if (isDraggingVolumeRef.current) {
      isDraggingVolumeRef.current = false;
      suppressNextTapRef.current = true;
      volumeIndicatorTimerRef.current = window.setTimeout(() => setVolumeIndicator(null), 500);
    }
  };

  // Time & progress tracker
  const handleTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    setCurrentTime(video.currentTime);

    // Offer the skip (or auto-skip) only inside this episode's real,
    // looked-up opening interval - if we never found one, introInterval
    // stays null and we never show a button or guess a timestamp.
    const inIntroWindow = !!introInterval
      && video.currentTime >= introInterval.start
      && video.currentTime < introInterval.end;

    if (inIntroWindow && autoSkipIntro && !autoSkippedRef.current) {
      autoSkippedRef.current = true;
      seekTo(introInterval!.end);
      setShowSkipIntro(false);
      setSkippedIntroToast(true);
      later(() => setSkippedIntroToast(false), 1800);
    } else {
      setShowSkipIntro(inIntroWindow && !autoSkipIntro);
    }

    // Same idea for the ending - real per-episode data only, manual skip
    // only (there's no "auto-skip outro" preference to honor here).
    const inOutroWindow = !!outroInterval
      && video.currentTime >= outroInterval.start
      && video.currentTime < outroInterval.end;
    setShowSkipOutro(inOutroWindow);
    setInOutro(inOutroWindow);

    // Netflix post-play: once the credits start (or, with no outro marker,
    // near the very end) offer the next episode with a filling countdown
    // that advances on its own when autoplay is on. The countdown runs on
    // playback time, so pausing pauses it too.
    const total = video.duration && isFinite(video.duration) ? video.duration : 0;
    const nearEnd = total > 0 && total - video.currentTime <= POST_PLAY_THRESHOLD_SECS;
    const wantPostPlay = !!hasNextEpisode && !!onNextEpisode && !postPlayDismissedRef.current
      && (inOutroWindow || nearEnd);
    if (wantPostPlay) {
      if (postPlayStartRef.current === null || video.currentTime < postPlayStartRef.current) {
        postPlayStartRef.current = video.currentTime;
      }
      const progress = Math.min(1, (video.currentTime - postPlayStartRef.current) / NEXT_EPISODE_COUNTDOWN_SECS);
      setPostPlayProgress(progress);
      if (progress >= 1 && autoPlayNext && !playerSleep.stopsAtEnd()) playNextEpisode();
    } else {
      postPlayStartRef.current = null;
      setPostPlayProgress(null);
    }

    // Buffer progress
    if (video.buffered.length > 0) {
      setBuffered(video.buffered.end(video.buffered.length - 1));
    }

    sleep.tick();

    lastPositionRef.current = video.currentTime;
    if (total > 0) lastDurationRef.current = total;
    // Throttled: timeupdate fires ~4x a second, and every save is a full
    // read-modify-write of the history list in storage.
    reportProgress(false);
  };

  // HLS/MSE streams can report NaN duration when 'loadedmetadata' first fires
  // (it only fires once); the real duration arrives later via 'durationchange'.
  const handleDurationChange = () => {
    if (videoRef.current && isFinite(videoRef.current.duration)) {
      durationUrlRef.current = streamSource.streamUrl;
      lastDurationRef.current = videoRef.current.duration;
      setDuration(videoRef.current.duration);
    }
  };

  const handleVideoError = () => {
    // With hls.js attached, element errors are MSE hiccups that its own
    // ERROR handler recovers from (or reports) - don't pre-empt it.
    if (hlsRef.current) return;
    // The cleanup detaching the source (removeAttribute + load) is not a
    // playback failure.
    if (!videoRef.current?.getAttribute('src')) return;
    console.warn('[VideoPlayer] Native video playback error');
    setIsPlaying(false);
    setStreamError('This stream failed to load.');
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    if (videoRef.current) {
      videoRef.current.currentTime = time;
      setCurrentTime(time);
    }
    resetControlsTimer();
  };

  // Picture-in-picture (browsers that support it): the video keeps playing in a small window.
  const canPip = typeof document !== 'undefined' && !!document.pictureInPictureEnabled;
  const togglePip = async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch (err) {
      console.warn('[player] picture-in-picture failed:', err);
    }
  };

  const toggleFullscreen = async () => {
    const container = containerRef.current;
    if (!container) return;

    // isFullscreen itself follows the fullscreenchange event.
    try {
      if (!document.fullscreenElement) {
        await container.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Fullscreen API unavailable/denied (some mobile WebViews) - ignore.
    }
  };

  // Quality choices only when the scraper gave genuinely different URLs -
  // the same URL under several labels is not a real choice.
  const qualityOptions = streamSource.qualities || [];
  const hasQualityChoice = new Set(qualityOptions.map(q => q.url)).size > 1;

  const episodeLabel = !episode
    ? ''
    : episode.title && !/^episode\s*\d+/i.test(episode.title)
      ? `E${episode.number} · ${episode.title}`
      : `E${episode.number}`;
  // Paused always shows the controls (Netflix behaviour); while playing they
  // follow the auto-hide timer / taps.
  const controlsVisible = (showControls || !isPlaying) && !isLocked && !panel && !streamError;

  const hasAudioSources = !!streamSource.audios && streamSource.audios.length > 1;
  const hasEpisodes = !!episodeList && episodeList.length > 1 && !!onSelectEpisode;
  const hasServers = !!servers && servers.length > 0 && !!onSelectServer;
  const qualityLabel = hasQualityChoice
    ? selectedQuality
    : hlsLevels.find(l => l.level === hlsLevel)?.label ?? 'Auto';
  const subtitle = [episodeLabel, streamSource.isFallback ? 'DEMO - SOURCE UNAVAILABLE' : ''].filter(Boolean).join(' · ');
  const pickSubtitle = (label: string | null) => {
    setActiveSubtitle(label);
    rememberSubtitleChoice(label);
  };

  return (
    <div
      ref={containerRef}
      className={`nf-player ${controlsVisible ? 'nf-controls-on' : ''}`}
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: '#000',
        zIndex: 9999,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden'
      }}
      onClick={handleTap}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {/* Video Element */}
      <video
        ref={videoRef}
        playsInline
        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
        onTimeUpdate={handleTimeUpdate}
        onDurationChange={handleDurationChange}
        onError={handleVideoError}
        onPlay={() => setIsPlaying(true)}
        onPause={() => {
          setIsPlaying(false);
          reportProgress(true);
        }}
        onEnded={() => {
          if (sleep.ended()) return;
          if (autoPlayNext && hasNextEpisode) playNextEpisode();
        }}
      >
        {streamSource.subtitles.map((track, i) => (
          <track
            key={i}
            kind="subtitles"
            label={track.label}
            src={resolvePlayableUrl(track.src, streamSource.referer)}
            default={track.default}
          />
        ))}
      </video>

      {isBuffering && !streamError && <Loader2 size={52} color="#fff" className="nf-spinner animate-spin" />}

      {/* Audio plays, no picture */}
      {videoTrackWarning && !streamError && <div className="nf-note" role="status">This video has sound but no picture.</div>}

      {/* Volume swipe indicator (right-side vertical drag) */}
      {volumeIndicator !== null && (
        <div className="nf-indicator">
          {volumeIndicator === 0 ? <VolumeX size={24} /> : <Volume2 size={24} />}
          <div className="nf-indicator-track">
            <div style={{ height: `${volumeIndicator}%` }} />
          </div>
        </div>
      )}

      {/* Double tap ripple feedback */}
      {doubleTapFeedback && (
        <div
          className="nf-ripple"
          style={doubleTapFeedback === 'left' ? { left: '12%' } : { right: '12%' }}
        >
          <div className="nf-seek-icon">
            {doubleTapFeedback === 'left' ? <RotateCcw size={40} strokeWidth={1.6} /> : <RotateCw size={40} strokeWidth={1.6} />}
            <span>10</span>
          </div>
        </div>
      )}

      <PlayerControls
        visible={controlsVisible}
        title={animeTitle}
        subtitle={subtitle}
        onBack={onBack}
        onFocus={resetControlsTimer}
        sleepLabel={sleep.label}
        onSleep={() => setPanel('sleep')}
        onPip={canPip ? () => { void togglePip(); } : undefined}
        onLock={lockScreen}
        isFullscreen={isFullscreen}
        onFullscreen={toggleFullscreen}
        isPlaying={isPlaying}
        onTogglePlay={togglePlay}
        onSeekBy={seekBy}
        currentTime={currentTime}
        duration={duration}
        buffered={buffered}
        onSeek={handleSeek}
        onEpisodes={hasEpisodes ? () => setPanel('episodes') : undefined}
        onAudio={() => setPanel('audio')}
        quality={qualityLabel}
        onQuality={() => setPanel('quality')}
        speed={playbackRate}
        onSpeed={() => setPanel('speed')}
        onMore={() => setPanel('more')}
        // playNextEpisode reads its ref only when the button is pressed, never during render.
        // oxlint-disable-next-line react/refs
        onNext={hasNextEpisode && onNextEpisode ? playNextEpisode : undefined}
      />

      {/* Skip and post-play stay reachable with the controls hidden */}
      {!isLocked && !panel && !streamError && (showSkipIntro || showSkipOutro || skippedIntroToast || postPlayProgress !== null) && (
        <CornerPills
          introSkipped={skippedIntroToast}
          onSkipIntro={showSkipIntro ? skipIntro : undefined}
          onSkipOutro={showSkipOutro ? skipOutro : undefined}
          onWatchCredits={postPlayProgress !== null && !inOutro ? dismissPostPlay : undefined}
          next={postPlayProgress !== null
            ? { progress: autoPlayNext && sleep.choice !== SLEEP_END ? postPlayProgress : 0, onClick: playNextEpisode }
            : undefined}
        />
      )}

      {/* ---------- Screen lock ---------- */}
      {isLocked && showUnlock && (
        <div className="nf-unlock" onClick={(e) => e.stopPropagation()}>
          <button onClick={unlockScreen} className="interactive nf-unlock-btn" aria-label="Unlock screen">
            <LockOpen size={26} />
          </button>
          <span>Screen Locked</span>
          <small>Tap to unlock</small>
        </div>
      )}

      {/* The technical reason is in the console only */}
      {streamError && (
        <PlayerMessage text={isOnline() ? CANT_PLAY_TEXT : OFFLINE_TEXT} onBack={onBack} heading={{ title: animeTitle, subtitle }}>
          <PlayerPill first onClick={retryStream}>Try again</PlayerPill>
          {onFailover && isOnline() && <PlayerPill onClick={tryAnotherServer}>Try another server</PlayerPill>}
        </PlayerMessage>
      )}

      {panel === 'speed' && <SpeedPanel rate={playbackRate} onChange={changeSpeed} onClose={closePanel} />}

      {(panel === 'more' || panel === 'sleep') && (
        <MorePanel
          sleep={sleep.choice}
          sleepLabel={sleep.label}
          onSleep={sleep.set}
          isFilm={!episode}
          startOnSleep={panel === 'sleep'}
          onClose={closePanel}
        />
      )}

      {panel === 'audio' && (
        <SidePanel title="Audio & subtitles" onClose={closePanel}>
          {(hasAudioSources || hlsAudios.length > 1) && (
            <section aria-label="Audio">
              <PanelHeading>Audio</PanelHeading>
              {hasAudioSources
                ? streamSource.audios!.map(item => (
                  <PanelRow key={item.label} label={item.label} checked={selectedAudio === item.label} onClick={() => switchAudio(item)} />
                ))
                : hlsAudios.map(item => (
                  <PanelRow key={item.index} label={item.label} checked={hlsAudio === item.index} onClick={() => selectHlsAudio(item.index)} />
                ))}
            </section>
          )}
          <section aria-label="Subtitles">
            <PanelHeading>Subtitles</PanelHeading>
            <PanelRow label="Off" checked={activeSubtitle === null} onClick={() => pickSubtitle(null)} />
            {streamSource.subtitles.map(track => (
              <PanelRow key={track.label} label={track.label} checked={activeSubtitle === track.label} onClick={() => pickSubtitle(track.label)} />
            ))}
          </section>
        </SidePanel>
      )}

      {(panel === 'quality' || panel === 'servers') && (
        <SidePanel
          title={hasServers ? 'Quality & servers' : 'Quality'}
          onClose={closePanel}
          tabs={hasServers ? [{ id: 'quality', label: 'Quality' }, { id: 'servers', label: 'Servers' }] : undefined}
          tab={panel}
          onTab={id => setPanel(id as Panel)}
        >
          {panel === 'servers' && hasServers ? (
            servers.map(srv => (
              <PanelRow
                key={srv.serverId}
                label={!srv.playing && srv.recommended ? `${srv.serverName}, fastest now` : srv.serverName}
                detail={[
                  healthLabel(srv.health),
                  srv.qualities.join(', '),
                  srv.audioTracks > 1 ? `${srv.audioTracks} languages` : ''
                ].filter(Boolean).join(' · ')}
                checked={srv.playing}
                onClick={() => {
                  closePanel();
                  if (!srv.playing) onSelectServer(srv.serverId, videoRef.current?.currentTime ?? currentTime);
                }}
              />
            ))
          ) : hasQualityChoice ? (
            qualityOptions.map(item => (
              <PanelRow key={item.quality} label={item.quality} checked={selectedQuality === item.quality} onClick={() => { switchQuality(item); closePanel(); }} />
            ))
          ) : (
            <>
              <PanelRow label="Auto" checked={hlsLevel === -1} onClick={() => { selectHlsLevel(-1); closePanel(); }} />
              {hlsLevels.length > 1 && hlsLevels.map(item => (
                <PanelRow key={item.height} label={item.label} checked={hlsLevel === item.level} onClick={() => { selectHlsLevel(item.level); closePanel(); }} />
              ))}
            </>
          )}
        </SidePanel>
      )}

      {panel === 'episodes' && hasEpisodes && (
        <EpisodePanel
          episodes={episodeList}
          currentId={episode?.id ?? ''}
          onSelect={ep => {
            closePanel();
            onSelectEpisode(ep);
          }}
          onClose={closePanel}
        />
      )}
    </div>
  );
};
