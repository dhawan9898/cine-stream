import { test } from 'node:test';
import assert from 'node:assert/strict';

const attrs = new Map<string, string>();
const mem = new Map<string, string>();
const localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } };
Object.assign(globalThis, {
  localStorage, window: { localStorage },
  document: { documentElement: { setAttribute: (k: string, v: string) => { attrs.set(k, v); } }, querySelector: () => null }
});
const { applyBackupTheme, getSavedTheme } = await import('./themeService.ts');

test('a restored backup applies its theme, and ignores one the app does not have', () => {
  assert.equal(applyBackupTheme(JSON.stringify({ preferences: { theme: 'light' } })), 'light');
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(getSavedTheme(), 'light');
  for (const file of ['{"preferences":{"theme":"neon"}}', '{}', 'null', 'not json']) assert.equal(applyBackupTheme(file), undefined, file);
  assert.equal(getSavedTheme(), 'light');
});
