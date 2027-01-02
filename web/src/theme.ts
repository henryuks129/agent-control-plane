// One theme for the whole page. Settings and the sidebar's switch both read
// and set it here, so they can never show different choices.
import { useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light' | 'system';
const listeners = new Set<() => void>();
const media = matchMedia('(prefers-color-scheme: light)');
let current: Theme = (['dark', 'light', 'system'] as const).find(value => value === localStorage.getItem('acp-theme')) ?? 'dark';

export const resolvedTheme = (theme: Theme = current) => (theme === 'system' ? (media.matches ? 'light' : 'dark') : theme);
const apply = () => { document.documentElement.dataset.theme = resolvedTheme(); listeners.forEach(listener => listener()); };
media.addEventListener('change', () => { if (current === 'system') apply(); });

export function setTheme(theme: Theme) {
  current = theme;
  localStorage.setItem('acp-theme', theme);
  apply();
}

// The snapshot carries the choice and what it resolves to, so a page using
// "system" renders again when the system's appearance changes.
const snapshot = () => `${current}:${resolvedTheme()}`;

export function useTheme(): [Theme, (theme: Theme) => void] {
  const value = useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, snapshot);
  return [value.split(':')[0] as Theme, setTheme];
}
