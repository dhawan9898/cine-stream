// LibraryScreen.tsx - Watch history and My List.
import React, { useEffect, useState } from 'react';
import { Bookmark, Clock, Download, Play, Trash2, X } from 'lucide-react';
import type { MediaItem } from '../services/tmdb.ts';
import {
  clearWatchHistory,
  getBookmarks,
  getWatchHistory,
  isEpisodeFinished,
  removeWatchHistory,
  subscribeLibraryChanges,
  type WatchHistoryItem
} from '../services/historyService.ts';
import { FadeImage } from 'streamkit/ui/FadeImage.tsx';
import { PosterCard } from '../components/PosterCard.tsx';
import { DownloadsList } from '../components/DownloadsList.tsx';
import { useDownloads } from '../services/useDownloads.ts';
import type { DownloadRecord } from '../services/downloadService.ts';
import { ConfirmModal } from 'streamkit/ui/ConfirmModal.tsx';
import { removeWithUndo } from 'streamkit/core/undo.ts';
import { usePendingRemovalKey } from 'streamkit/ui/UndoToast.tsx';
import { hapticLight, hapticMedium, hapticSuccess, hapticWarning } from '../services/hapticsService.ts';
import { EmptyState } from 'streamkit/ui/EmptyState.tsx';
import { imageSrcSet } from '../services/tmdb.ts';

interface LibraryScreenProps {
  onPlayMedia: (item: MediaItem, season?: number, episode?: number) => void;
  onSelectMedia: (item: MediaItem) => void;
  // Plays a downloaded movie/episode (offline).
  onPlayDownload: (record: DownloadRecord) => void;
  // Empty lists offer a way to fill them: Home.
  onBrowse?: () => void;
  // Goes up each time Downloads should be shown.
  showDownloads?: number;
}

// Titles shown at first, and added by each "Show more".
const PAGE = 60;

const historyToMedia = (item: WatchHistoryItem): MediaItem => ({
  id: item.id,
  title: item.title,
  mediaType: item.type,
  poster: item.poster,
  backdrop: item.backdrop,
  overview: '',
  releaseDate: '',
  voteAverage: 0,
  // So the player asks for the same audio language, and suggestions know the genres.
  language: item.language,
  genreIds: item.genreIds
});


export const LibraryScreen: React.FC<LibraryScreenProps> = ({ onPlayMedia, onSelectMedia, onPlayDownload, onBrowse, showDownloads = 0 }) => {
  const [tab, setTab] = useState<'history' | 'list' | 'downloads'>('history');
  const [shownFor, setShownFor] = useState(0);
  if (showDownloads !== shownFor) {
    setShownFor(showDownloads);
    setTab('downloads');
  }
  const [visible, setVisible] = useState(PAGE);
  const downloadedCount = useDownloads().filter(d => d.state === 'completed').length;
  const [history, setHistory] = useState<WatchHistoryItem[]>(() => getWatchHistory());
  const [list, setList] = useState<MediaItem[]>(() => getBookmarks());
  const [confirming, setConfirming] = useState(false);
  const removing = usePendingRemovalKey();
  const shownHistory = history.filter(h => removing !== `${h.type}-${h.id}`);

  useEffect(() => subscribeLibraryChanges(() => {
    setHistory(getWatchHistory());
    setList(getBookmarks());
  }), []);

  return (
    <div className="screen-scroll" style={{ paddingBottom: '110px' }}>
      <div className="screen-bar" style={{ justifyContent: 'space-between' }}>
        <h1 className="screen-title">My Library</h1>
        {tab === 'history' && history.length > 0 && (
          <button
            onClick={() => { hapticWarning(); setConfirming(true); }}
            className="interactive"
            aria-label="Clear watch history"
            style={{ minHeight: '44px', background: 'none', border: 'none', color: 'var(--accent-danger)', fontSize: '13px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}
          >
            <Trash2 size={16} />
            <span>Clear</span>
          </button>
        )}
      </div>

      <ConfirmModal
        open={confirming}
        title="Clear Watch History"
        message="Are you sure you want to clear your watch history? This cannot be undone."
        confirmLabel="Clear"
        cancelLabel="Cancel"
        danger
        onConfirm={() => { clearWatchHistory(); setConfirming(false); hapticSuccess(); }}
        onCancel={() => setConfirming(false)}
      />

      <div className="seg-fit" style={{ padding: '16px 20px 8px 20px' }}>
        <div className="seg-track" role="tablist" aria-label="Library sections">
          <button onClick={() => { hapticLight(); setTab('history'); }} role="tab" id="lib-tab-history" aria-selected={tab === 'history'} aria-controls="lib-panel" className={`interactive seg-pill ${tab === 'history' ? 'active' : ''}`}>
            <Clock size={16} />
            <span className="seg-label">History</span>
            {shownHistory.length > 0 && <span className="seg-count">{shownHistory.length}</span>}
          </button>
          <button onClick={() => { hapticLight(); setTab('list'); }} role="tab" id="lib-tab-list" aria-selected={tab === 'list'} aria-controls="lib-panel" className={`interactive seg-pill ${tab === 'list' ? 'active' : ''}`}>
            <Bookmark size={16} />
            <span className="seg-label">My List</span>
            {list.length > 0 && <span className="seg-count">{list.length}</span>}
          </button>
          <button onClick={() => { hapticLight(); setTab('downloads'); }} role="tab" id="lib-tab-downloads" aria-selected={tab === 'downloads'} aria-controls="lib-panel" className={`interactive seg-pill ${tab === 'downloads' ? 'active' : ''}`}>
            <Download size={16} />
            <span className="seg-label">Downloads</span>
            {downloadedCount > 0 && <span className="seg-count">{downloadedCount}</span>}
          </button>
        </div>
      </div>

      <div style={{ padding: '12px 20px' }} role="tabpanel" id="lib-panel" aria-labelledby={`lib-tab-${tab}`}>
        {tab === 'downloads' ? (
          <DownloadsList onPlay={onPlayDownload} />
        ) : tab === 'history' ? (
          shownHistory.length === 0 ? (
            <EmptyState icon={<Clock size={40} color="var(--accent-primary)" />} title="No watch history" text="Movies and episodes you stream will appear here so you can easily resume." action={onBrowse ? { label: 'Find something to watch', onClick: onBrowse } : undefined} />
          ) : (
            <div className="tab-panel" style={{ display: 'flex', flexDirection: 'column' }}>
              {shownHistory.slice(0, visible).map(item => (
                <div
                  key={`${item.type}-${item.id}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`Resume ${item.title}${item.type === 'tv' && item.season ? `, season ${item.season} episode ${item.episode}` : ''}, ${Math.round(item.progressPercent)}% watched`}
                  onClick={() => { hapticMedium(); onPlayMedia(historyToMedia(item), item.season, item.episode); }}
                  onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); hapticMedium(); onPlayMedia(historyToMedia(item), item.season, item.episode); } }}
                  className="interactive media-row history-row"
                >
                  <div className="media-row-thumb">
                    <FadeImage {...imageSrcSet(item.backdrop || item.poster, '132px')} alt="" loading="lazy" />
                    <span className="play-mark"><Play size={14} fill="currentColor" /></span>
                    <span className="bar"><i style={{ transform: `scaleX(${Math.min(100, item.progressPercent) / 100})` }} /></span>
                  </div>
                  <div className="media-row-text">
                    <h3>{item.title}</h3>
                    <p className="status">
                      {item.type === 'tv' && item.season ? `S${item.season} E${item.episode} · ` : ''}{item.type === 'tv' && isEpisodeFinished(item) ? 'Watched, plays the next one' : `${Math.round(item.progressPercent)}% watched`}
                    </p>
                  </div>
                  <button
                    onClick={(e) => { e.stopPropagation(); hapticLight(); removeWithUndo({ key: `${item.type}-${item.id}`, label: item.title, commit: () => removeWatchHistory(item.id, item.type) }); }}
                    className="interactive glass-pill"
                    aria-label={`Remove ${item.title} from history`}
                    style={{ width: '32px', height: '32px', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', color: 'var(--text-muted)', flexShrink: 0 }}
                  >
                    <X size={15} />
                  </button>
                </div>
              ))}
              {shownHistory.length > visible && (
                <button onClick={() => { hapticLight(); setVisible(n => n + PAGE); }} className="interactive glass-pill" style={{ alignSelf: 'center', minHeight: '44px', margin: '12px 0', padding: '0 20px', borderRadius: 'var(--radius-full)', fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>
                  Show more
                </button>
              )}
            </div>
          )
        ) : list.length === 0 ? (
          <EmptyState icon={<Bookmark size={40} color="var(--accent-primary)" />} title="Your list is empty" text="Tap + on a movie or show to save it here." action={onBrowse ? { label: 'Browse movies and shows', onClick: onBrowse } : undefined} />
        ) : (
          <div className="grid-collection tab-panel">
            {list.map(media => (
              <PosterCard key={`${media.mediaType}-${media.id}`} media={media} onSelect={onSelectMedia} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
