// Hash navigation keeps a static preview inside its own document, including refreshes.
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';
// Fragment URLs in srcdoc resolve against the parent, so keep embedded routes in memory.
let embeddedPath = location.protocol === 'about:' ? '/threads/sample-thread' : undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
window.addEventListener('hashchange', notify);
export function navigate(to: string, replace = false) {
  if (embeddedPath !== undefined) {
    embeddedPath = to;
    notify();
    return;
  }
  const target = '#' + to;
  if (location.hash === target) return;
  if (replace) { history.replaceState(null, '', target); notify(); }
  else location.hash = to;
}
export function usePath(): string { return useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => embeddedPath ?? (location.hash.slice(1) || '/')); }
export const segments = (path: string) => path.split('/').filter(Boolean).map(segment => {
  try { return decodeURIComponent(segment); }
  catch { return segment; }
});
export function Link({ to, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  const click = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); navigate(to);
  };
  return <a href={'#' + to} onClick={click} {...rest} />;
}
