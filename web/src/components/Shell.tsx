// The frame every page sits in: the project/thread sidebar and the top bar.
// Layout and classes follow the app design; the content is real.
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { Link, usePath } from '../router';
import { useApp } from '../state';
import { Banner, Lockup, StatusDot } from './ui';

interface ShellControls { toggleSidebar: () => void }
const ShellContext = createContext<ShellControls>({ toggleSidebar: () => {} });

export function useTheme(): [string, (theme: string) => void] {
  const [theme, setTheme] = useState(() => localStorage.getItem('acp-theme') || 'dark');
  useEffect(() => {
    const apply = () => {
      const resolved = theme === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : theme;
      document.documentElement.dataset.theme = resolved;
    };
    apply();
    localStorage.setItem('acp-theme', theme);
    if (theme !== 'system') return;
    const media = matchMedia('(prefers-color-scheme: light)');
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
  return [theme, setTheme];
}

function Sidebar({ open, onClose, onHide }: { open: boolean; onClose: () => void; onHide: () => void }) {
  const { overview, threads } = useApp();
  const path = usePath();
  const [theme, setTheme] = useTheme();
  const waiting = threads?.filter(thread => thread.status !== 'working' && thread.changedFiles > 0 && !thread.decided).length ?? 0;
  const nav = (to: string, icon: Parameters<typeof Icon>[0]['name'], label: string, count?: number) => (
    <Link className={`nav-item ${path === to || path.startsWith(`${to}/`) ? 'active' : ''}`} to={to} onClick={onClose}>
      <Icon name={icon} /><span>{label}</span>{count ? <span className="count">{count}</span> : null}
    </Link>
  );
  const resolvedDark = theme === 'dark' || (theme === 'system' && document.documentElement.dataset.theme === 'dark');
  return (
    <aside className={`sidebar ${open ? 'open' : ''}`} id="sidebar">
      <div className="row" style={{ paddingRight: 4 }}>
        <Link className="brand" to="/" aria-label="acp home" style={{ marginBottom: 0 }}><Lockup height={24} /></Link>
        <button className="quiet icon-btn spacer" onClick={onHide} aria-label="Hide sidebar" title="Hide sidebar"><Icon name="panel" /></button>
      </div>
      <div style={{ height: 18 }} />
      <Link className="nav-item new-thread" to="/" style={{ border: '1px solid var(--line)' }} onClick={onClose}><Icon name="plus" />New thread</Link>
      <div className="project" title={overview?.project.root ?? ''}>
        <Icon name="folder" /><span className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{overview?.project.name ?? '…'}</span>
      </div>
      <nav className="threads" aria-label="Threads">
        {threads === null && <span className="xs muted" style={{ padding: '6px 10px 6px 28px' }}>Loading…</span>}
        {threads?.length === 0 && <span className="xs muted" style={{ padding: '6px 10px 6px 28px' }}>No threads yet</span>}
        {threads?.map(thread => (
          <Link key={thread.id} className={`nav-item thread-link ${path === `/threads/${thread.id}` ? 'active' : ''}`} to={`/threads/${thread.id}`} onClick={onClose} title={thread.name}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{thread.name}</span><StatusDot status={thread.status} />
          </Link>
        ))}
      </nav>
      <nav className="nav-group" aria-label="Workspace">
        {nav('/review', 'review', 'Review', waiting)}
        {nav('/agents', 'agents', 'Agents')}
        {nav('/memory', 'memory', 'Memory')}
        {nav('/library', 'library', 'Library')}
        {nav('/saved', 'bookmark', 'Saved')}
      </nav>
      <div className="sidebar-foot">
        <Link className={`nav-item account ${path === '/settings' ? 'active' : ''}`} to="/settings" onClick={onClose}><span className="avatar"><Icon name="settings" className="xs" /></span><span className="grow">Settings</span></Link>
        <button className="quiet icon-btn" onClick={() => setTheme(resolvedDark ? 'light' : 'dark')} aria-label="Switch theme" title="Switch theme"><Icon name={resolvedDark ? 'sun' : 'moon'} /></button>
      </div>
    </aside>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { online, reload } = useApp();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('acp-side') === 'closed');
  const [drawer, setDrawer] = useState(false);
  const toggleSidebar = () => {
    if (window.innerWidth <= 650) { setDrawer(open => !open); return; }
    setCollapsed(value => { localStorage.setItem('acp-side', value ? 'open' : 'closed'); return !value; });
  };
  return (
    <ShellContext.Provider value={{ toggleSidebar }}>
      <div className={`app ${collapsed ? 'collapsed' : ''}`}>
        <Sidebar open={drawer} onClose={() => setDrawer(false)} onHide={toggleSidebar} />
        <div className={`scrim ${drawer ? 'open' : ''}`} onClick={() => setDrawer(false)} />
        <div className="main" style={{ minHeight: 0 }}>
          {!online && (
            <div style={{ padding: '10px 22px 0' }}>
              <Banner tone="bad" icon="wifi" action={<button onClick={() => void reload()}><Icon name="refresh" />Reconnect</button>}>
                acp is not reachable. What you see is the last known state; nothing here is live until it reconnects.
              </Banner>
            </div>
          )}
          {children}
        </div>
      </div>
    </ShellContext.Provider>
  );
}

export function Top({ crumb, title, actions }: { crumb: ReactNode; title: ReactNode; actions?: ReactNode }) {
  const { toggleSidebar } = useContext(ShellContext);
  return (
    <header className="top">
      <button className="quiet icon-btn menu-btn" onClick={toggleSidebar} aria-label="Show or hide sidebar" title="Sidebar"><Icon name="panel" /></button>
      <div className="grow" style={{ minWidth: 0 }}><div className="crumb">{crumb}</div><h1>{title}</h1></div>
      {actions && <div className="actions">{actions}</div>}
    </header>
  );
}

/** A non-thread page: top bar plus a centred column. */
export function Page({ crumb, title, actions, children }: { crumb: ReactNode; title: string; actions?: ReactNode; children: ReactNode }) {
  useEffect(() => { document.title = `acp · ${title}`; }, [title]);
  return (
    <>
      <Top crumb={crumb} title={title} actions={actions} />
      <div className="body"><section className="main scroll"><div className="page">{children}</div></section></div>
    </>
  );
}
