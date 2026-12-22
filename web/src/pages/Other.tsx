// Settings, the pages designed but not built yet, and the full-page states
// for when acp cannot be used at all.
import type { ReactNode } from 'react';
import { Page } from '../components/Shell';
import { useTheme, type Theme } from '../theme';
import { Empty, Lockup } from '../components/ui';
import { Icon } from '../icons';
import { useApp } from '../state';
import { SilenceSetting } from '../voice/Voice';

export function SettingsPage() {
  const [theme, setTheme] = useTheme();
  const { overview } = useApp();
  const row = (title: string, sub: string, control: ReactNode) => <div className="item"><span className="grow">{title}{sub && <span className="sub">{sub}</span>}</span>{control}</div>;
  return (
    <Page crumb="Workspace" title="Settings">
      <div className="page-head"><div><h2>Settings</h2><p>Kept in this browser unless it says otherwise.</p></div></div>
      <div className="section-title">Appearance</div>
      <div className="list">{row('Theme', '', <div className="seg" style={{ margin: 0 }}>{([['dark', 'Dark'], ['light', 'Light'], ['system', 'System']] as Array<[Theme, string]>).map(([key, label]) => <button key={key} className={theme === key ? 'on' : ''} aria-pressed={theme === key} style={{ padding: '0 10px' }} onClick={() => setTheme(key)}>{label}</button>)}</div>)}</div>
      <div className="section-title">Voice</div>
      <div className="list"><SilenceSetting /></div>
      <div className="section-title">Work</div>
      <div className="list">
        {row('Changes need your approval', 'Always on. Approval writes files into your project; acp never commits, pushes or merges.', <span className="muted"><Icon name="lock" /></span>)}
        {row('Planner and plan first', 'Not built into the app yet.', <span className="soon">soon</span>)}
      </div>
      <div className="section-title">This workspace</div>
      <div className="list">
        {row('Project folder', '', <span className="mono xs secondary" style={{ wordBreak: 'break-all' }}>{overview?.project.root ?? 'unknown'}</span>)}
        {row('acp version', '', <span className="mono xs secondary">{overview?.version ?? 'unknown'}</span>)}
      </div>
    </Page>
  );
}

export function NotBuiltPage({ title, what }: { title: string; what: string }) {
  return (
    <Page crumb="Workspace" title={title}>
      <div className="page-head"><div><h2>{title}</h2><p>{what}</p></div></div>
      <Empty icon={title === 'Saved' ? 'bookmark' : 'library'} title={`${title} is not built yet`}>The design is approved; the server side does not exist yet, so this page shows nothing rather than sample data.</Empty>
    </Page>
  );
}

export function FullPage({ title, text, command, onRetry, busy }: { title: string; text: string; command?: string; onRetry: () => void; busy?: boolean }) {
  return (
    <div className="scroll" style={{ height: '100%', background: 'var(--surface)' }}>
      <div className="center"><div className="hero">
        <Lockup height={26} />
        <h2 style={{ marginTop: 28 }}>{title}</h2>
        <p>{text}</p>
        {command && <code className="mono card" style={{ display: 'block' }}>{command}</code>}
        <div className="row" style={{ marginTop: 18 }}><button className="primary" onClick={onRetry} disabled={busy}><Icon name="refresh" />Try again</button></div>
      </div></div>
    </div>
  );
}
