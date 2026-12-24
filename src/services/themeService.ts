// themeService.ts - CineStream's theme manager, built on the shared theme store.
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { createThemeStore } from 'streamkit/core/theme.ts';

export type Theme = 'dark' | 'obsidian' | 'slate' | 'light';

const THEMES: readonly Theme[] = ['dark', 'obsidian', 'slate', 'light'];
export const isTheme = (v: unknown): v is Theme => (THEMES as readonly unknown[]).includes(v);

const store = createThemeStore<Theme>({
  key: 'cinestream_theme',
  // index.html reads this key before first paint.
  syncKey: 'cinestream_theme',
  themes: THEMES,
  fallback: 'dark'
});

export const getSavedTheme = store.getSync;

// Status and navigation bar icons. Dark icons are right only for the Light theme AND while the page
// itself is drawn under the status bar (edge to edge). Otherwise Android paints the bar with the app's
// dark window colour (patch-android.mjs), as it does on most phones below Android 15.
let shown: Theme = getSavedTheme();
let darkScreens = 0;
let pageUnderBar = false;
let probe: HTMLElement | null = null;

function syncSystemBars(): void {
  if (!Capacitor.isNativePlatform()) return;
  const darkIcons = shown === 'light' && darkScreens === 0 && pageUnderBar;
  SystemBars.setStyle({ style: darkIcons ? SystemBarsStyle.Light : SystemBarsStyle.Dark }).catch(() => undefined);
}

// The inset arrives after the first paint, and goes while the bars are hidden: watch it.
function watchStatusBarInset(): void {
  if (probe || !Capacitor.isNativePlatform() || typeof ResizeObserver === 'undefined') return;
  probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none';
  document.body.appendChild(probe);
  new ResizeObserver(() => {
    pageUnderBar = (probe?.offsetHeight ?? 0) > 0;
    syncSystemBars();
  }).observe(probe);
}

/** For a black full-screen view (player, trailer): light icons until the returned function is called. */
export function holdDarkBars(): () => void {
  darkScreens++;
  syncSystemBars();
  return () => { darkScreens--; syncSystemBars(); };
}

export function applyTheme(theme: Theme): void {
  store.apply(theme);
  shown = theme;
  watchStatusBarInset();
  syncSystemBars();
  void store.set(theme).catch(() => undefined);
}

/** Applies the theme a backup file carries, if it names one the app has. */
export function applyBackupTheme(backup: string): Theme | undefined {
  try {
    const theme = (JSON.parse(backup) as { preferences?: { theme?: unknown } } | null)?.preferences?.theme;
    if (!isTheme(theme)) return undefined;
    applyTheme(theme);
    return theme;
  } catch {
    return undefined;
  }
}
