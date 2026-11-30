// widgetSync.ts - Keeps the home-screen widget's copy of the newest history up to date (native only).
import { Capacitor } from '@capacitor/core';
import { getWatchHistory, subscribeLibraryChanges } from './historyService.ts';
import { Widget } from '../plugins/widgetPlugin.ts';

let timer: ReturnType<typeof setTimeout> | null = null;
let last = '';

function push(): void {
  timer = null;
  const items = getWatchHistory().slice(0, 3).map(h => ({ id: h.id, type: h.type, title: h.title, poster: h.poster, season: h.season, episode: h.episode, at: h.lastWatchedAt }));
  const json = JSON.stringify(items);
  if (json === last) return;
  last = json;
  Widget.setHistory({ items }).catch(() => undefined);
}

/** Starts following the library (progress saves often, so pushes are batched). */
export function startWidgetSync(): void {
  if (!Capacitor.isNativePlatform()) return;
  push();
  subscribeLibraryChanges(() => { if (!timer) timer = setTimeout(push, 4000); });
}
