// The message box. `/` lists acp's words and the project's skills (real,
// from the server); `@` picks the agent for a new thread. Controls the
// design shows but acp cannot do yet are visible, disabled and marked "soon".
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, type AgentInfo, type SlashEntry, type ThreadMode } from '../api';
import { Icon } from '../icons';
import { AgentMark, Soon } from './ui';

interface Props {
  agents: AgentInfo[];
  /** The agent a send goes to. For a follow-up it is the thread's own and cannot change. */
  agent: string | null;
  onAgent?: (id: string) => void;
  mode?: ThreadMode;
  onMode?: (mode: ThreadMode) => void;
  onSend: (text: string) => Promise<boolean>;
  working?: boolean;
  onStop?: () => void;
  /** Why sending is off right now, shown in place of the hint. */
  blocked?: string | null;
  placeholder?: string;
  initial?: string;
}

let slashCache: Promise<SlashEntry[]> | undefined;
const loadSlash = () => (slashCache ??= api.slash().then(reply => reply.entries).catch(error => { slashCache = undefined; throw error; }));

export function Composer({ agents, agent, onAgent, mode, onMode, onSend, working, onStop, blocked, placeholder, initial = '' }: Props) {
  const [text, setText] = useState(initial);
  const [menu, setMenu] = useState<'' | 'slash' | 'at'>('');
  const [slash, setSlash] = useState<SlashEntry[] | null>(null);
  const [slashError, setSlashError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [sending, setSending] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { setText(initial); }, [initial]);
  useEffect(() => {
    if (menu !== 'slash' || slash) return;
    loadSlash().then(setSlash, error => setSlashError(error instanceof Error ? error.message : String(error)));
  }, [menu, slash]);

  const current = agents.find(candidate => candidate.id === agent);
  const query = menu === 'slash' && text.startsWith('/') ? text.slice(1).split(/\s/)[0].toLowerCase() : '';
  const slashItems = useMemo(() => (slash ?? []).filter(entry => entry.label.slice(1).toLowerCase().startsWith(query)).slice(0, 40), [slash, query]);
  const atItems = agents;
  const items = menu === 'slash' ? slashItems.length : menu === 'at' ? atItems.length : 0;

  const pickSlash = (entry: SlashEntry) => { setText(`${entry.label} `); setMenu(''); area.current?.focus(); };
  const pickAgent = (candidate: AgentInfo) => {
    if (!candidate.canStartThreads) return;
    onAgent?.(candidate.id);
    if (text.startsWith('@')) setText(text.replace(/^@\S*\s?/, ''));
    setMenu('');
    area.current?.focus();
  };

  const send = async () => {
    const message = text.trim();
    if (!message || sending || blocked || working) return;
    setSending(true);
    try {
      if (await onSend(message)) setText('');
    } finally {
      setSending(false);
    }
  };

  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // While an input method is composing, Enter confirms the composition.
    if (event.nativeEvent.isComposing) return;
    if (menu && items) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setSelected(value => (value + 1) % items); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setSelected(value => (value - 1 + items) % items); return; }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (menu === 'slash') pickSlash(slashItems[selected]); else pickAgent(atItems[selected]);
        return;
      }
    }
    if (event.key === 'Escape') { setMenu(''); return; }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); }
  };

  const change = (value: string) => {
    setText(value);
    setSelected(0);
    if (value.startsWith('/') && !/\s/.test(value)) setMenu('slash');
    else if (value.startsWith('@') && !/\s/.test(value) && onAgent) setMenu('at');
    else if (menu) setMenu('');
  };

  return (
    <div className="composer-wrap">
      <div className="composer">
        {menu === 'slash' && (
          <div className="popover" role="menu" aria-label="acp words and skills">
            {!slash && !slashError && <div className="empty-row">Loading…</div>}
            {slashError && <div className="empty-row">Could not load the list: {slashError}</div>}
            {slash && slashItems.length === 0 && <div className="empty-row">Nothing starts with /{query}</div>}
            {slashItems.map((entry, i) => (
              <button key={entry.label} role="menuitem" className={i === selected ? 'sel' : ''} onMouseDown={event => event.preventDefault()} onClick={() => pickSlash(entry)} title={entry.source ?? undefined}>
                <span className="mono">{entry.label}</span><span className="k" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 170 }}>{entry.kind === 'skill' ? `skill · ${entry.about}` : entry.about}</span>
              </button>
            ))}
          </div>
        )}
        {menu === 'at' && (
          <div className="popover" role="menu" aria-label="Choose an agent">
            {atItems.length === 0 && <div className="empty-row">No agents found yet</div>}
            {atItems.map((candidate, i) => (
              <button key={candidate.id} role="menuitem" className={i === selected ? 'sel' : ''} disabled={!candidate.canStartThreads} onMouseDown={event => event.preventDefault()} onClick={() => pickAgent(candidate)}>
                <AgentMark agent={candidate.id} name={candidate.name} size="sm" />{candidate.name}
                <span className="k">{candidate.canStartThreads ? 'ready' : candidate.readiness === 'ready' ? 'not in threads yet' : candidate.readiness.replace('-', ' ')}</span>
              </button>
            ))}
          </div>
        )}
        <label className="sr-only" htmlFor="ask">Message</label>
        <textarea id="ask" ref={area} rows={2} value={text} onChange={event => change(event.target.value)} onKeyDown={keys} onBlur={() => setTimeout(() => setMenu(''), 120)}
          placeholder={placeholder ?? 'Ask acp to build, fix, or explore…'} disabled={sending} />
        <div className="bar">
          <button className="quiet icon-btn" aria-label="Attach (not built yet)" title="Attachments are not built yet" disabled><Icon name="plus" /></button>
          {onAgent ? (
            <button className="quiet" aria-label="Choose the agent" onClick={() => { setMenu(menu === 'at' ? '' : 'at'); setSelected(0); }}>
              {current ? <AgentMark agent={current.id} name={current.name} size="sm" /> : <Icon name="agents" />}
              <span className="lbl">{current?.name ?? 'Choose an agent'}</span><Icon name="down" />
            </button>
          ) : current ? (
            <span className="row xs secondary" style={{ padding: '0 6px' }}><AgentMark agent={current.id} name={current.name} size="sm" /><span className="lbl">{current.name}</span></span>
          ) : null}
          {onMode && mode && (
            <button className={`quiet ${mode === 'edit' ? 'on' : ''}`} aria-pressed={mode === 'edit'} onClick={() => onMode(mode === 'edit' ? 'ask' : 'edit')}
              title={mode === 'edit' ? 'The agent may change files in its own worktree' : 'The agent reads and answers; it cannot change files'}>
              <Icon name={mode === 'edit' ? 'file' : 'lock'} /><span className="lbl">{mode === 'edit' ? 'Can edit' : 'Read only'}</span>
            </button>
          )}
          <button className="quiet" disabled title="Plan first is not built yet"><Icon name="plan" /><span className="lbl">Plan first</span><Soon /></button>
          <span className="spacer" />
          <button className="quiet icon-btn" disabled aria-label="Hold to talk (not built yet)" title="Voice is not built yet"><Icon name="mic" /></button>
          {working && onStop && <button className="quiet icon-btn" onClick={onStop} aria-label="Stop the agent" title="Stop the agent"><Icon name="stop" /></button>}
          <button className="primary send" aria-label="Send" onClick={() => void send()} disabled={!text.trim() || sending || Boolean(blocked) || Boolean(working)}><Icon name="send" /></button>
        </div>
      </div>
      <div className="hint">
        <span>{blocked ?? (working ? 'The agent is working. Follow-ups open when it finishes.' : <><button className="link" style={{ color: 'inherit' }} onClick={() => { setText('/'); setMenu('slash'); setSelected(0); area.current?.focus(); }}>/ words &amp; skills</button>{onAgent && <> · <button className="link" style={{ color: 'inherit' }} onClick={() => { setMenu('at'); setSelected(0); area.current?.focus(); }}>@ choose an agent</button></>}</>)}</span>
        <span className="row" style={{ gap: 4 }}><Icon name="lock" className="xs" />Changes need your approval</span>
      </div>
    </div>
  );
}
