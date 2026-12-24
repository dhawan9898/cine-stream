// themeService.ts - CineStream's theme manager, built on the shared theme store.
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

export function applyTheme(theme: Theme): void {
  store.apply(theme);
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
