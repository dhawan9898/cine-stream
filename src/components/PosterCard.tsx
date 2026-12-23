// PosterCard.tsx - A CineStream title as a poster tile (rails, browse pages, More Like This).
import React, { memo } from 'react';
import type { MediaItem } from '../services/tmdb.ts';
import { prefetchMediaDetails, posterSrcSet } from '../services/tmdb.ts';
import { PosterTile } from 'streamkit/ui/PosterTile.tsx';
import { hapticMedium } from '../services/hapticsService.ts';
import { openPreview } from '../services/previewService.ts';
import { Priority, prefetchStream } from '../providers/index.ts';

interface PosterCardProps {
  media: MediaItem;
  // Receives the card's media so callers can pass one stable handler for a whole
  // list (an inline closure per card would defeat memo()).
  // The poster's on-screen rect lets the title page fly the poster into place.
  onSelect: (media: MediaItem, rect?: DOMRect) => void;
  // Fixed width for use inside a horizontal rail; omit to fill a grid cell
  // (grid cells also show the title underneath).
  width?: number;
  badge?: string;
  // Long-press opens a quick preview; by default the shared one rendered by App.
  onPreview?: (media: MediaItem) => void;
}

const warm = (media: MediaItem) => {
  prefetchMediaDetails(media.id, media.mediaType);
  prefetchStream({
    id: media.id,
    type: media.mediaType,
    title: media.title,
    language: media.language,
    season: 1,
    episode: 1
  }, { priority: Priority.FOCUS });
};

export const PosterCard: React.FC<PosterCardProps> = memo(({ media, onSelect, width, badge, onPreview = openPreview }) => (
  <PosterTile
    title={media.title}
    image={media.poster ? posterSrcSet(media.poster) : undefined}
    width={width}
    caption={width ? undefined : media.title}
    badge={badge}
    note={media.voteAverage >= 1 ? media.voteAverage.toFixed(1) : undefined}
    onSelect={rect => onSelect(media, rect)}
    onPreview={() => onPreview(media)}
    onWarm={() => warm(media)}
    onPress={hapticMedium}
  />
));
