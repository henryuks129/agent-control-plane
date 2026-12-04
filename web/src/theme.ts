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

export function useTheme(): [Theme, (theme: Theme) => void] {
  const theme = useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => current);
  return [theme, setTheme];
}
