import openCodeLogo from '../marks/opencode-light.svg?inline';
import codexLogo from '../marks/openai-mark.svg?inline';
import claudeLogo from '../marks/claude-mark.svg?inline';
// Small pieces shared by every page, ported from the app design's markup.
import type { ReactNode } from 'react';
import { MARK, WORD } from '../brand';
import { Icon, type IconName } from '../icons';
import type { ThreadStatus, ThreadSummary, TurnContext } from '../api';

export function Symbol({ size = 24 }: { size?: number }) {
  return <svg className="mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: MARK }} />;
}

export function Lockup({ height = 24 }: { height?: number }) {
  return (
    <span className="brand" style={{ display: 'inline-flex', alignItems: 'center', gap: Math.round(height * 0.34) }}>
      <Symbol size={Math.round(height * 1.05)} />
      <svg height={height} viewBox={`0 10 ${WORD.w} 30`} role="img" aria-label="acp" style={{ width: 'auto', overflow: 'visible' }} dangerouslySetInnerHTML={{ __html: WORD.body }} />
    </span>
  );
}

// Official marks on white tiles, never recoloured (design rule). Agents
// without a supplied mark get their initial, not an invented logo.
const MARKS: Record<string, string> = { claude: claudeLogo, codex: codexLogo, opencode: openCodeLogo };

export function AgentMark({ agent, name, size = '' }: { agent: string; name?: string; size?: '' | 'sm' | 'lg' }) {
  const src = MARKS[agent];
  if (src) return <span className={`prov ${size}`}><img src={src} alt={name ?? agent} /></span>;
  return <span className={`prov local ${size}`} title={name ?? agent} style={{ fontSize: 11, fontWeight: 600 }}>{(name ?? agent).slice(0, 1).toUpperCase()}</span>;
}

const STATUS_LABEL: Record<ThreadStatus, string> = { working: 'Working', 'needs-you': 'Needs you', done: 'Done', stopped: 'Stopped' };

/** An open question or a finished plan is what the person can act on, so it is named before the status. */
export const statusLabel = (thread: Pick<ThreadSummary, 'status' | 'question' | 'plan'>) => (thread.question ? 'Needs your answer' : thread.plan === 'ready' ? 'Plan ready' : STATUS_LABEL[thread.status]);

export function StatusDot({ status }: { status: ThreadStatus }) {
  const cls = status === 'working' ? '' : status === 'needs-you' ? 'wait' : 'off';
  if (status === 'done') return null;
  return <span className={`dot ${cls}`} title={STATUS_LABEL[status]} />;
}

export function StateLabel({ thread }: { thread: Pick<ThreadSummary, 'status' | 'question' | 'plan'> }) {
  const { status } = thread;
  if (status === 'done') return <span className="state"><Icon name="check" />Done</span>;
  if (status === 'working') return <span className="state"><span className="dot" />Working</span>;
  if (status === 'needs-you') return <span className="state wait"><span className="dot wait" />{statusLabel(thread)}</span>;
  return <span className="state off">Stopped</span>;
}

export function Empty({ icon, title, children, action }: { icon: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} />
      <strong>{title}</strong>
      {children && <span className="sm">{children}</span>}
      {action && <div style={{ marginTop: 14 }}>{action}</div>}
    </div>
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="list" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div className="item" key={i}>
          <span className="skel" style={{ width: 26, height: 26 }} />
          <span className="grow">
            <span className="skel" style={{ display: 'block', height: 10, width: '40%' }} />
            <span className="skel" style={{ display: 'block', height: 8, width: '25%', marginTop: 7 }} />
          </span>
        </div>
      ))}
    </div>
  );
}

export function Banner({ tone, icon, children, action }: { tone: 'ok' | 'warn' | 'bad'; icon: IconName; children: ReactNode; action?: ReactNode }) {
  return <div className={`banner ${tone}`} role={tone === 'bad' ? 'alert' : 'status'}><Icon name={icon} /><span className="grow">{children}</span>{action}</div>;
}

/** Marks a control that is designed but not built yet, so it is never mistaken for a working one. */
export const Soon = () => <span className="soon">soon</span>;

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '';
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 0) {
    const minutes = Math.max(1, Math.round(-seconds / 60));
    if (minutes < 60) return `in ${minutes} min`;
    if (minutes < 2880) return `in ${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
    return `in ${Math.round(minutes / 1440)} days`;
  }
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

/**
 * An agent's words as text, with only code marked: fenced blocks and
 * `inline code`. No HTML from the agent is ever rendered.
 */
export function AgentText({ text, error = false }: { text: string; error?: boolean }) {
  const parts = text.split(/```[^\n]*\n?([\s\S]*?)```/g);
  return (
    <div className={`agent-text ${error ? 'err' : ''}`}>
      {parts.map((part, i) => i % 2 === 1
        ? <pre key={i}>{part.replace(/\n$/, '')}</pre>
        : part.split(/(`[^`\n]+`)/g).map((piece, j) => (piece.startsWith('`') && piece.endsWith('`') && piece.length > 2 ? <code key={`${i}-${j}`}>{piece.slice(1, -1)}</code> : piece)))}
    </div>
  );
}

/** What + added to a message. */
export function ContextChips({ context }: { context: TurnContext }) {
  const items = [
    ...context.attachments.map(file => ({ icon: (file.type.startsWith('image/') ? 'image' : 'file') as 'image' | 'file', label: file.name })),
    ...context.folders.map(folder => ({ icon: 'folder' as const, label: folder })),
    ...context.skills.map(name => ({ icon: 'library' as const, label: name })),
    ...context.mcp.map(name => ({ icon: 'link' as const, label: name })),
  ];
  return <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>{items.map(item => <span className="chip" key={`${item.icon}${item.label}`}><Icon name={item.icon} />{item.label}</span>)}</div>;
}
