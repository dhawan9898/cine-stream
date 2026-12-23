// YouTubeRail.tsx - Home's "Free on YouTube": new full films from official channels. Shown once the viewer has
// added a YouTube key (Settings > Sources > YouTube Films); a film plays in YouTube's own player.
import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { RailSection, ResumeCard } from 'streamkit/ui/Rail.tsx';
import { languageName } from '../providers/index.ts';
import { deviceRegion } from '../services/tmdb.ts';
import { hapticMedium } from '../services/hapticsService.ts';
import { newYouTubeFilms, type NewYouTubeFilm } from '../services/youtubeFilms.ts';
import { saveYouTubePosition, YOUTUBE_KEY_EVENT, youTubePosition } from '../services/youtubeKey.ts';

const YouTubePlayer = lazy(() => import('streamkit/ui/YouTubePlayer.tsx').then(m => ({ default: m.YouTubePlayer })));
/** After Home's own rows have loaded. */
const START_MS = 1500;

export const YouTubeRail: React.FC<{ paused: boolean }> = ({ paused }) => {
  const [films, setFilms] = useState<NewYouTubeFilm[]>([]);
  const [playing, setPlaying] = useState<NewYouTubeFilm | null>(null);
  const [keyVersion, setKeyVersion] = useState(0);
  const close = useCallback(() => setPlaying(null), []);

  useEffect(() => {
    const onKey = () => setKeyVersion(v => v + 1);
    window.addEventListener(YOUTUBE_KEY_EVENT, onKey);
    return () => window.removeEventListener(YOUTUBE_KEY_EVENT, onKey);
  }, []);

  useEffect(() => {
    if (paused) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void newYouTubeFilms(deviceRegion()).then(list => { if (!cancelled) setFilms(list); });
    }, START_MS);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [paused, keyVersion]);

  if (!films.length) return null;
  const about = (f: NewYouTubeFilm) => [languageName(f.language), `${f.channel} on YouTube`].filter(Boolean).join(' • ');
  return (
    <>
      <RailSection title="Free on YouTube">
        {films.map(f => (
          <ResumeCard
            key={f.videoId}
            title={f.title}
            meta={about(f)}
            percent={(youTubePosition(f.videoId) / (f.minutes * 60)) * 100}
            image={{ src: f.image }}
            label={`Play ${f.title}`}
            onOpen={() => { hapticMedium(); setPlaying(f); }}
          />
        ))}
      </RailSection>
      {playing && createPortal(
        <Suspense fallback={null}>
          <YouTubePlayer
            key={playing.videoId}
            source={{ videoId: playing.videoId }}
            title={playing.title}
            subtitle={about(playing)}
            start={{ index: 0, seconds: youTubePosition(playing.videoId) }}
            onPosition={at => saveYouTubePosition(playing.videoId, at.seconds, at.duration)}
            onClose={close}
          />
        </Suspense>, document.body)}
    </>
  );
};
