// HeroCarousel.tsx - Netflix-style featured banner: swipe between the top
// titles (native scroll-snap, so it tracks the finger 1:1), with page dots and
// an auto-advance that steps aside while the user is touching, hovering or focusing it, when a
// screen covers it, and when Reduce Motion is on. A press that lands while an auto-advance is
// sliding brings back the slide the user saw, so a button never acts on the next title. Each slide is its own card, so a swipe moves the whole tile.
// Data-agnostic: each app maps its own items to HeroSlide.
import React, { useEffect, useRef, useState } from 'react';
import { Play, Plus, Check, Info } from 'lucide-react';
import { FadeImage } from './FadeImage.tsx';
import { prefersReducedMotion } from '../core/motion.ts';

const AUTO_ADVANCE_MS = 6000;
// After a manual swipe, wait this long before auto-advancing again.
const USER_IDLE_MS = 10000;
const HERO_HEIGHT = 400;
// Longer than a smooth scroll to the next slide takes.
const ADVANCE_SLIDE_MS = 700;

export interface HeroSlide {
  key: string;
  title: string;
  image: string;
  /** Small pills after the rank badge, e.g. ['TV', '12 eps']. */
  chips: string[];
  /** One line under the title, e.g. genres. */
  subline?: string;
  description?: string;
  saved: boolean;
}

export interface HeroCarouselProps {
  slides: HeroSlide[];
  rankLabel: string;
  primaryLabel: string;
  onPrimary: (key: string) => void;
  /** Adds an "Info" button next to the primary one. */
  onSecondary?: (key: string) => void;
  onToggleSaved: (key: string) => void;
  /** Show the words "My List" next to the +/check icon. */
  showListLabel?: boolean;
  /** True while another screen covers this one - no auto-advance then. */
  paused?: boolean;
}

/** Distance from one slide to the next (a slide is a card with a gap after it, not the track's width). */
function slideStep(track: HTMLDivElement): number {
  const first = track.children[0] as HTMLElement | undefined;
  const second = track.children[1] as HTMLElement | undefined;
  return (second && first ? second.offsetLeft - first.offsetLeft : track.clientWidth) || 1;
}

export const HeroCarousel: React.FC<HeroCarouselProps> = ({
  slides, rankLabel, primaryLabel, onPrimary, onSecondary, onToggleSaved, showListLabel = false, paused = false
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const lastTouchRef = useRef<number>(0);
  // Pointer over the carousel, or focus inside it (keyboard, TV remote, screen reader).
  const holdRef = useRef(false);
  // While an auto-advance slides: the slide it left, and until when.
  const advancingRef = useRef<{ from: number; until: number } | null>(null);
  const [index, setIndex] = useState<number>(0);

  // Current slide follows the scroll position (rAF-throttled).
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setIndex(Math.max(0, Math.min(slides.length - 1, Math.round(track.scrollLeft / slideStep(track)))));
      });
    };
    track.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      track.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [slides.length]);

  const goTo = (i: number) => {
    const track = trackRef.current;
    if (!track) return;
    track.scrollTo({ left: i * slideStep(track), behavior: 'smooth' });
  };

  // Auto-advance; skipped while hidden, covered, or recently touched.
  useEffect(() => {
    if (slides.length < 2 || paused) return;
    const timer = window.setInterval(() => {
      if (document.hidden || holdRef.current || prefersReducedMotion() || Date.now() - lastTouchRef.current < USER_IDLE_MS) return;
      const track = trackRef.current;
      if (!track) return;
      const current = Math.round(track.scrollLeft / slideStep(track));
      advancingRef.current = { from: current, until: Date.now() + ADVANCE_SLIDE_MS };
      goTo((current + 1) % slides.length);
    }, AUTO_ADVANCE_MS);
    return () => window.clearInterval(timer);
  }, [slides.length, paused]);

  const markTouched = () => { lastTouchRef.current = Date.now(); };

  // A press during an auto-advance: put back the slide that was on screen when the finger came down.
  const onPress = () => {
    markTouched();
    const advancing = advancingRef.current;
    advancingRef.current = null;
    const track = trackRef.current;
    if (!advancing || !track || Date.now() > advancing.until) return;
    track.scrollTo({ left: advancing.from * slideStep(track), behavior: 'instant' });
  };

  if (slides.length === 0) {
    return <div className="skeleton hero-carousel-container" style={{ height: `${HERO_HEIGHT}px` }} />;
  }

  const chipStyle: React.CSSProperties = { fontSize: '11px', fontWeight: 600, padding: '3px 8px', borderRadius: '6px', color: '#cbd5e1' };

  return (
    <div className="hero-carousel-container">
      <div
        ref={trackRef}
        className="hero-track"
        onTouchStart={onPress}
        onPointerDown={onPress}
        onWheel={markTouched}
        onPointerEnter={e => { if (e.pointerType === 'mouse') holdRef.current = true; }}
        onPointerLeave={e => { if (e.pointerType === 'mouse') holdRef.current = false; }}
        onFocus={() => { holdRef.current = true; }}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) holdRef.current = false; }}
      >
        {slides.map((slide, i) => (
          <div key={slide.key} className="hero-slide" style={{ height: `${HERO_HEIGHT}px` }}>
            <FadeImage
              src={slide.image}
              alt=""
              loading={i === 0 ? 'eager' : 'lazy'}
              fetchPriority={i === 0 ? 'high' : 'auto'}
              className="hero-img"
            />
            <div className="hero-overlay">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                <span className="hero-rank">#{i + 1} in {rankLabel}</span>
                {slide.chips.map(chip => (
                  <span key={chip} className="glass-pill-dark" style={chipStyle}>{chip}</span>
                ))}
              </div>
              <h1 className="hero-title">{slide.title}</h1>
              {slide.subline && (
                <div style={{ fontSize: '12px', fontWeight: 600, color: '#e5e5e5', marginBottom: '6px', textShadow: '0 1px 6px rgba(0,0,0,0.8)' }}>
                  {slide.subline}
                </div>
              )}
              {slide.description && <p className="hero-desc">{slide.description}</p>}
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <button onClick={() => onPrimary(slide.key)} className="interactive hero-play">
                  <Play size={18} fill="#000" />
                  <span>{primaryLabel}</span>
                </button>
                {onSecondary && (
                  <button onClick={() => onSecondary(slide.key)} className="interactive glass-pill-dark hero-list" aria-label="More info">
                    <Info size={18} />
                    <span>Info</span>
                  </button>
                )}
                <button
                  onClick={() => onToggleSaved(slide.key)}
                  className="interactive glass-pill-dark hero-list"
                  aria-label={slide.saved ? 'Remove from My List' : 'Add to My List'}
                  aria-pressed={slide.saved}
                >
                  {slide.saved ? <Check size={18} /> : <Plus size={18} />}
                  {showListLabel && <span>My List</span>}
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      {slides.length > 1 && (
        <div className="hero-dots" role="tablist" aria-label="Featured titles">
          {slides.map((slide, i) => (
            <button
              key={slide.key}
              role="tab"
              aria-selected={i === index}
              aria-label={`Show ${slide.title}`}
              onClick={() => { markTouched(); goTo(i); }}
              className={i === index ? 'hero-dot active' : 'hero-dot'}
            />
          ))}
        </div>
      )}
    </div>
  );
};
