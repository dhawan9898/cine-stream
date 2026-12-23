// DownloadsList.tsx - Library "Downloads" tab: saved movies and episodes, grouped by title.
import React, { useEffect, useMemo, useState } from 'react';
import { Download, WifiOff } from 'lucide-react';
import { FadeImage } from 'streamkit/ui/FadeImage.tsx';
import { ConfirmModal } from 'streamkit/ui/ConfirmModal.tsx';
import { DownloadRow, DownloadsToolbar } from 'streamkit/ui/DownloadControls.tsx';
import {
  downloadNext, downloadsSupported, formatBytes, getDownloadSettings, getOfflinePoster, pauseAllDownloads,
  pauseDownload, removeAllDownloads, removeDownload, resumeDownload, startDownload, type DownloadRecord
} from '../services/downloadService.ts';
import { useDownloads } from '../services/useDownloads.ts';
import { hapticLight, hapticMedium, hapticSuccess, hapticWarning } from '../services/hapticsService.ts';

interface DownloadsListProps {
  onPlay: (record: DownloadRecord) => void;
}

interface Group {
  key: string;
  type: 'movie' | 'tv';
  mediaId: number;
  title: string;
  poster?: string;
  items: DownloadRecord[];
}

export const DownloadsList: React.FC<DownloadsListProps> = ({ onPlay }) => {
  const downloads = useDownloads();
  const [posters, setPosters] = useState<Record<string, string>>({});
  const [confirmingClear, setConfirmingClear] = useState(false);

  const groups = useMemo<Group[]>(() => {
    const byTitle = new Map<string, Group>();
    for (const rec of downloads) {
      const key = `${rec.media.mediaType}-${rec.media.id}`;
      let g = byTitle.get(key);
      if (!g) {
        g = { key, type: rec.media.mediaType, mediaId: rec.media.id, title: rec.media.title, poster: rec.media.poster, items: [] };
        byTitle.set(key, g);
      }
      g.items.push(rec);
    }
    for (const g of byTitle.values()) {
      g.items.sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
    }
    return [...byTitle.values()];
  }, [downloads]);

  // Cover art saved with the download keeps showing offline.
  useEffect(() => {
    let cancelled = false;
    for (const g of groups) {
      if (posters[g.key]) continue;
      getOfflinePoster(g.type, g.mediaId).then(p => {
        if (p && !cancelled) setPosters(prev => (prev[g.key] ? prev : { ...prev, [g.key]: p }));
      });
    }
    return () => { cancelled = true; };
  }, [groups, posters]);

  if (!downloadsSupported()) {
    return (
      <div style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--text-secondary)' }}>
        <WifiOff size={40} color="var(--accent-primary)" style={{ margin: '0 auto 12px auto', opacity: 0.8 }} />
        <p style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)', marginBottom: '6px' }}>Downloads need the Android app</p>
        <p style={{ fontSize: '13px' }}>Install the CineStream APK to save movies and episodes and watch them offline.</p>
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <div style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--text-secondary)' }}>
        <Download size={40} color="var(--accent-primary)" style={{ margin: '0 auto 12px auto', opacity: 0.8 }} />
        <p style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)', marginBottom: '6px' }}>No downloads yet</p>
        <p style={{ fontSize: '13px' }}>Tap the download button on a movie or episode to watch it without internet.</p>
      </div>
    );
  }

  const total = downloads.reduce((sum, r) => sum + (r.state === 'completed' ? r.bytes : 0), 0);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <DownloadsToolbar
        used={formatBytes(total)}
        unfinished={downloads.filter(r => r.state !== 'completed' && r.state !== 'failed').length}
        paused={getDownloadSettings().pausedAll}
        onPauseAll={paused => { hapticLight(); void pauseAllDownloads(paused); }}
        onDeleteAll={() => { hapticWarning(); setConfirmingClear(true); }}
      />

      <ConfirmModal
        open={confirmingClear}
        title="Delete all downloads"
        message="Every downloaded movie and episode will be removed from this device."
        confirmLabel="Delete"
        cancelLabel="Cancel"
        danger
        onConfirm={async () => { setConfirmingClear(false); await removeAllDownloads(); hapticSuccess(); }}
        onCancel={() => setConfirmingClear(false)}
      />

      {groups.map(g => (
        <div key={g.key} className="glass-panel" style={{ borderRadius: 'var(--radius-md)', overflow: 'hidden', padding: '12px' }}>
          <div style={{ display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '8px' }}>
            <div style={{ width: '48px', height: '68px', borderRadius: 'var(--radius-sm)', overflow: 'hidden', flexShrink: 0, background: 'var(--track-bg)' }}>
              <FadeImage src={posters[g.key] || g.poster} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            </div>
            <div style={{ minWidth: 0 }}>
              <h3 style={{ fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.title}</h3>
              <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                {g.type === 'movie' ? 'Movie' : `${g.items.length} episode${g.items.length === 1 ? '' : 's'}`}
              </p>
            </div>
          </div>

          {g.items.map(rec => (
            <DownloadRow
              key={rec.id}
              record={rec}
              label={rec.media.mediaType === 'movie' ? rec.media.title : `S${rec.season ?? 1}:E${rec.episode ?? 1}${rec.episodeName ? ` · ${rec.episodeName}` : ''}`}
              formatBytes={formatBytes}
              onTap={hapticLight}
              onPlay={() => { hapticMedium(); onPlay(rec); }}
              onRetry={() => { startDownload(rec.media, rec.season, rec.episode, rec.episodeName).catch(() => undefined); }}
              onPause={() => { void pauseDownload(rec.id); }}
              onResume={() => { void resumeDownload(rec.id); }}
              onDownloadNext={() => { void downloadNext(rec.id); }}
              onDelete={() => { void removeDownload(rec.id); }}
            />
          ))}
        </div>
      ))}
    </div>
  );
};
