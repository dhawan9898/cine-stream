// widgetPlugin.ts - The Continue watching widget (android: WidgetPlugin.java, ContinueWatchingWidget.java).
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface WidgetItem { id: number; type: 'movie' | 'tv'; title: string; poster: string; season?: number; episode?: number; at: number }

interface WidgetPluginApi {
  setHistory(options: { items: WidgetItem[] }): Promise<void>;
  takeLaunchTitle(): Promise<{ id?: number; type?: 'movie' | 'tv'; title?: string; poster?: string }>;
  addListener(event: 'launchTitle', fn: (e: { id: number; type: 'movie' | 'tv'; title: string; poster: string }) => void): Promise<PluginListenerHandle>;
}

export const Widget = registerPlugin<WidgetPluginApi>('Widget');
