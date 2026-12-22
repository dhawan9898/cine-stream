// YouTubePlayer.tsx - Plays an official YouTube upload of a film in YouTube's own embedded player.
//
// YouTube's terms shape this screen: its player, controls and ads stay as they are, nothing is drawn over
// the player, playback stops when the app goes to the background, and YouTube is named as the source.
import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { useBackHandler } from 'streamkit/core/backStack.ts';
import { useDialogFocus } from 'streamkit/ui/useDialogFocus.ts';
import { languageName } from '../providers/index.ts';
import { saveYouTubePosition, youTubePosition, type YouTubeFilm } from '../services/youtubeIndex.ts';

interface YTPlayer { getCurrentTime(): number; getDuration(): number; pauseVideo(): void }
interface YTApi { Player: new (el: HTMLIFrameElement, opts: { events: Record<string, (e: { data: number }) => void> }) => YTPlayer }
type YTWindow = Window & { YT?: YTApi; onYouTubeIframeAPIReady?: () => void };

const SAVE_EVERY_MS = 10_000;

let api: Promise<YTApi> | null = null;
/** YouTube's player script, loaded the first time a film is opened. */
function loadApi(): Promise<YTApi> {
  const w = window as YTWindow;
  api ??= new Promise<YTApi>((resolve, reject) => {
    w.onYouTubeIframeAPIReady = () => resolve(w.YT!);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { api = null; s.remove(); reject(new Error('YouTube player script did not load')); };
    document.head.appendChild(s);
  });
  return api;
}

function errorText(code: number): string {
  if (code === 100) return 'This film was taken down from YouTube.';
  if (code === 101 || code === 150) return 'The channel does not allow this film to play here.';
  return "YouTube couldn't play this film here.";
}

interface YouTubePlayerProps {
  film: YouTubeFilm;
  title: string;
  onClose: () => void;
}

export const YouTubePlayer: React.FC<YouTubePlayerProps> = ({ film, title, onClose }) => {
  const frame = useRef<HTMLIFrameElement>(null);
  const [error, setError] = useState<string | null>(null);
  useBackHandler(true, onClose);
  const dialogRef = useDialogFocus<HTMLDivElement>(true);

  const [src] = useState(() => `https://www.youtube.com/embed/${film.videoId}?${new URLSearchParams({
    autoplay: '1', playsinline: '1', rel: '0', enablejsapi: '1', origin: window.location.origin, start: String(youTubePosition(film.videoId))
  })}`);

  useEffect(() => {
    let player: YTPlayer | null = null;
    let ready = false;
    let gone = false;
    const save = () => { if (player && ready) saveYouTubePosition(film.videoId, player.getCurrentTime(), player.getDuration()); };
    loadApi().then(YT => {
      if (gone || !frame.current) return;
      player = new YT.Player(frame.current, {
        events: { onReady: () => { ready = true; }, onError: e => setError(errorText(e.data)) }
      });
    }).catch(() => { if (!gone) setError("YouTube couldn't be reached. Check your connection."); });
    const onHidden = () => { if (document.hidden && ready) { save(); player?.pauseVideo(); } };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const timer = window.setInterval(save, SAVE_EVERY_MS);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('keydown', onKey);
    return () => {
      save();
      gone = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('keydown', onKey);
    };
  }, [film.videoId, onClose]);

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={`${title} on YouTube`} data-modal-root="true" className="yt-player">
      <div className="yt-player-bar">
        <div className="yt-player-heading">
          <h3>{title}</h3>
          <span>{[languageName(film.language), `${film.channel} on YouTube`].filter(Boolean).join(' • ')}</span>
        </div>
        <button onClick={onClose} className="interactive yt-player-close" aria-label="Close player"><X size={20} /></button>
      </div>
      {error ? (
        <div role="alert" className="yt-player-error">{error}</div>
      ) : (
        <iframe
          ref={frame}
          src={src}
          title={`${title} on YouTube`}
          className="yt-player-frame"
          // YouTube refuses to play (error 153) when it is not told which app embeds it.
          referrerPolicy="strict-origin-when-cross-origin"
          allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
          allowFullScreen
        />
      )}
      <div className="yt-player-links">
        <a href={`https://www.youtube.com/watch?v=${film.videoId}`} target="_blank" rel="noopener" className="interactive"><ExternalLink size={14} aria-hidden="true" /> Open in YouTube</a>
        <a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener" className="interactive">YouTube Terms of Service</a>
      </div>
    </div>
  );
};
