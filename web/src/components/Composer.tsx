// The message box. `/` lists acp's words and the project's skills (real,
// from the server); `@` picks the agent for a new thread. Controls the
// design shows but acp cannot do yet are visible, disabled and marked "soon".
import { agentState, modelName } from '../../../src/app/agent-state';
import { SignIn } from './SignIn';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, currentProject, type AgentInfo, type Attachment, type Capabilities, type FolderListing, type MessageContext, type SlashEntry, type ThreadMode } from '../api';
import { Icon } from '../icons';
import { AgentMenu, ModelMenu, usableAgents } from './Pickers';
import { AgentMark, Soon } from './ui';

interface Props {
  agents: AgentInfo[];
  /** The agent a send goes to. In a thread, picking another moves the thread to it. */
  agent: string | null;
  onAgent?: (id: string) => void;
  mode?: ThreadMode;
  onMode?: (mode: ThreadMode) => void;
  /** The thread's mode. An agent without it cannot be picked. */
  needs?: ThreadMode;
  /** null: the agent's own default. */
  model?: string | null;
  onModel?: (model: string | null) => void;
  /** False when the thread already has a model, which can be changed but not taken away. */
  canClearModel?: boolean;
  onSend: (text: string, context?: MessageContext) => Promise<boolean>;
  /** The agent is busy: a message sent now waits in the thread's queue. */
  working?: boolean;
  onStop?: () => void;
  /** Why sending is off right now, shown in place of the hint. */
  blocked?: string | null;
  placeholder?: string;
  initial?: string;
}

// Each project has its own skills, so the list is kept per project.
const slashCache = new Map<string, Promise<SlashEntry[]>>();
const loadSlash = () => {
  const key = currentProject() ?? '';
  let entries = slashCache.get(key);
  if (!entries) {
    entries = api.slash().then(reply => reply.entries).catch(error => { slashCache.delete(key); throw error; });
    slashCache.set(key, entries);
  }
  return entries;
};

export function Composer({ agents, agent, onAgent, mode, onMode, needs, model = null, onModel, canClearModel = true, onSend, working, onStop, blocked, placeholder, initial = '' }: Props) {
  const [text, setText] = useState(initial);
  const [menu, setMenu] = useState<'' | 'slash' | 'at' | 'plus' | 'folder' | 'skills' | 'model'>('');
  // What + added to this message. Uploads happen as soon as a file is picked.
  const [files, setFiles] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(0);
  const [folders, setFolders] = useState<string[]>([]);
  const [skills, setSkills] = useState<string[]>([]);
  const [mcp, setMcp] = useState<string[]>([]);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [browse, setBrowse] = useState<FolderListing | null>(null);
  const [plusError, setPlusError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // The + menus stay open while you work in them; a click elsewhere closes them.
  useEffect(() => {
    if (!menu) return;
    const outside = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) setMenu(''); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [menu]);
  const [slash, setSlash] = useState<SlashEntry[] | null>(null);
  const [slashError, setSlashError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [sending, setSending] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { setText(initial); }, [initial]);
  // What was read for one project is not shown in another.
  const project = currentProject();
  useEffect(() => { setSlash(null); setSlashError(null); setCaps(null); setBrowse(null); }, [project]);
  useEffect(() => {
    if (menu !== 'slash' || slash) return;
    loadSlash().then(setSlash, error => setSlashError(error instanceof Error ? error.message : String(error)));
  }, [menu, slash]);

  const current = agents.find(candidate => candidate.id === agent);
  const needsSignIn = Boolean(current && agentState(current, needs, Boolean(onMode)).signIn);
  // Asked for only when the person tries to use the agent, and gone once they send or pick another.
  const [askSignIn, setAskSignIn] = useState<string | null>(null);
  const query = menu === 'slash' && text.startsWith('/') ? text.slice(1).split(/\s/)[0].toLowerCase() : '';
  const slashItems = useMemo(() => (slash ?? []).filter(entry => entry.label.slice(1).toLowerCase().startsWith(query)).slice(0, 40), [slash, query]);
  const atItems = usableAgents(agents, needs);
  const items = menu === 'slash' ? slashItems.length : menu === 'at' ? atItems.length : 0;

  const pickSlash = (entry: SlashEntry) => { setText(`${entry.label} `); setMenu(''); area.current?.focus(); };
  const pickAgent = (candidate: AgentInfo) => {
    onAgent?.(candidate.id);
    if (text.startsWith('@')) setText(text.replace(/^@\S*\s?/, ''));
    setMenu('');
    area.current?.focus();
  };

  const addFiles = async (list: FileList | File[]) => {
    setPlusError(null);
    for (const file of Array.from(list)) {
      setUploading(count => count + 1);
      try {
        const saved = await api.upload(file);
        setFiles(current => [...current, saved]);
      } catch (failure) {
        setPlusError(`${file.name}: ${failure instanceof Error ? failure.message : String(failure)}`);
      } finally {
        setUploading(count => count - 1);
      }
    }
  };
  const openFolders = async (path: string) => {
    setMenu('folder');
    try { setBrowse(await api.projectFolders(path)); } catch (failure) { setPlusError(failure instanceof Error ? failure.message : String(failure)); setMenu(''); }
  };
  const openSkills = async () => {
    setMenu('skills');
    if (!caps) try { setCaps(await api.capabilities()); } catch (failure) { setPlusError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const toggle = (list: string[], set: (next: string[]) => void, name: string) => set(list.includes(name) ? list.filter(item => item !== name) : [...list, name]);
  const context = (): MessageContext | undefined => (files.length || folders.length || skills.length || mcp.length
    ? { attachments: files.map(file => file.id), folders, skills, mcp } : undefined);

  const send = async () => {
    const message = text.trim();
    if (!message || sending || blocked || uploading) return;
    if (needsSignIn && current) { setMenu(''); setAskSignIn(current.id); return; }
    setSending(true);
    setAskSignIn(null);
    try {
      if (await onSend(message, context())) { setText(''); setFiles([]); setFolders([]); setSkills([]); setMcp([]); }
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

  const chips = [
    ...files.map(file => ({ key: `f${file.id}`, icon: (file.type.startsWith('image/') ? 'image' : 'file') as 'image' | 'file', label: file.name, remove: () => setFiles(files.filter(item => item.id !== file.id)) })),
    ...folders.map(folder => ({ key: `d${folder}`, icon: 'folder' as const, label: folder, remove: () => setFolders(folders.filter(item => item !== folder)) })),
    ...skills.map(name => ({ key: `s${name}`, icon: 'library' as const, label: name, remove: () => setSkills(skills.filter(item => item !== name)) })),
    ...mcp.map(name => ({ key: `m${name}`, icon: 'link' as const, label: name, remove: () => setMcp(mcp.filter(item => item !== name)) })),
  ];

  return (
    <div className="composer-wrap">
      <div className="composer" ref={box} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); void addFiles(event.dataTransfer.files); } }}>
        <input ref={picker} type="file" multiple hidden onChange={event => { if (event.target.files) void addFiles(event.target.files); event.target.value = ''; }} />
        {menu === 'plus' && (
          <div className="popover" role="menu" aria-label="Add to this message">
            <button role="menuitem" onClick={() => { setMenu(''); picker.current?.click(); }}><Icon name="image" />Files or photos</button>
            <button role="menuitem" onClick={() => void openFolders('')}><Icon name="folder" />Folder</button>
            <button role="menuitem" onClick={() => { setText('/'); setMenu('slash'); setSelected(0); area.current?.focus(); }}><span className="mono" style={{ width: 17, textAlign: 'center' }}>/</span>Command</button>
            <button role="menuitem" onClick={() => void openSkills()}><Icon name="library" />Skills &amp; MCP</button>
          </div>
        )}
        {menu === 'folder' && browse && (
          <div className="popover" role="menu" aria-label="Choose a folder">
            <div className="sub-head mono">{browse.path || 'project'}</div>
            {browse.parent !== null && <button onClick={() => void openFolders(browse.parent ?? '')}><Icon name="back" />..</button>}
            {browse.entries.map(entry => <button key={entry.path} onClick={() => void openFolders(entry.path)}><Icon name="folder" />{entry.name}<span className="k"><Icon name="chev" className="xs" /></span></button>)}
            {browse.entries.length === 0 && <div className="empty-row">No folders inside</div>}
            {browse.path && <button className="sel" onClick={() => { if (!folders.includes(browse.path)) setFolders([...folders, browse.path]); setMenu(''); area.current?.focus(); }}><Icon name="plus" />Add {browse.path}</button>}
          </div>
        )}
        {menu === 'skills' && (
          <div className="popover" role="menu" aria-label="Skills and MCP servers" style={{ width: 320 }}>
            {!caps && <div className="empty-row">Loading…</div>}
            {caps && <div className="sub-head">Skills</div>}
            {caps?.skills.map(skill => (
              <label className="opt" key={skill.name} title={skill.summary}><input type="checkbox" checked={skills.includes(skill.name)} onChange={() => toggle(skills, setSkills, skill.name)} /><span className="mono">{skill.name}</span><small>{skill.source}</small></label>
            ))}
            {caps && <div className="sub-head">MCP servers</div>}
            {caps?.mcp.map(server => (
              <label className="opt" key={server.name}><input type="checkbox" checked={mcp.includes(server.name)} onChange={() => toggle(mcp, setMcp, server.name)} /><span className="mono">{server.name}</span><small>{server.from}</small></label>
            ))}
            {caps && caps.mcp.length === 0 && <div className="empty-row">None yet. Bring them in with <span className="mono">acp import</span>.</div>}
            <button className="sel" onClick={() => { setMenu(''); area.current?.focus(); }}><Icon name="check" />Done</button>
          </div>
        )}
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
          <AgentMenu agents={agents} needs={needs} isNew={Boolean(onMode)} selected={selected} onPick={pickAgent} />
        )}
        {menu === 'model' && current && onModel && (
          <ModelMenu agent={current} model={model} canClear={canClearModel} onPick={next => { onModel(next); setMenu(''); area.current?.focus(); }} onClose={() => { setMenu(''); area.current?.focus(); }} />
        )}
        {current && askSignIn === current.id && (
          <div className="ask-sign-in">{needsSignIn && <span className="sm">You’re not signed in to {current.name}. Sign in, then send your message: it stays here.</span>}<SignIn agent={current} /></div>
        )}
        {(chips.length > 0 || uploading > 0) && (
          <div className="chips">
            {chips.map(chip => <span className="chip-x" key={chip.key}><Icon name={chip.icon} /><span>{chip.label}</span><button onClick={chip.remove} aria-label={`Remove ${chip.label}`}><Icon name="close" /></button></span>)}
            {uploading > 0 && <span className="chip-x"><span className="muted">Adding {uploading}…</span></span>}
          </div>
        )}
        {plusError && <p className="xs" style={{ color: 'var(--danger)', margin: '0 0 6px' }}>{plusError}</p>}
        <label className="sr-only" htmlFor="ask">Message</label>
        <textarea id="ask" ref={area} rows={2} value={text} onChange={event => change(event.target.value)} onKeyDown={keys} onBlur={() => setTimeout(() => setMenu(current => (current === 'slash' || current === 'at' ? '' : current)), 120)}
          placeholder={placeholder ?? 'Ask acp to build, fix, or explore…'} disabled={sending} />
        <div className="bar">
          <button className={`quiet icon-btn ${menu === 'plus' ? 'on' : ''}`} aria-label="Add files, a folder, a command or skills" aria-haspopup="menu" aria-expanded={menu === 'plus'} onClick={() => setMenu(menu === 'plus' ? '' : 'plus')}><Icon name="plus" /></button>
          {onAgent ? (
            <button className="quiet" aria-label="Choose the agent" onClick={() => { setMenu(menu === 'at' ? '' : 'at'); setSelected(0); }}>
              {current ? <AgentMark agent={current.id} name={current.name} size="sm" /> : <Icon name="agents" />}
              <span className="lbl">{current?.name ?? 'Choose an agent'}</span><Icon name="down" />
            </button>
          ) : current ? (
            <span className="row xs secondary" style={{ padding: '0 6px' }}><AgentMark agent={current.id} name={current.name} size="sm" /><span className="lbl">{current.name}</span></span>
          ) : null}
          {onModel && current && (current.canStartThreads || needsSignIn) && (
            <button className="quiet" aria-label={`Choose the model. Now: ${model ? modelName(current, model) : 'default'}`} aria-haspopup="dialog" aria-expanded={menu === 'model'} onClick={() => setMenu(menu === 'model' ? '' : 'model')}>
              <span className="model-name">{model ? modelName(current, model) : 'Default model'}</span><Icon name="down" />
            </button>
          )}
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
          <button className="primary send" aria-label={working ? 'Add to the queue' : 'Send'} title={working ? 'Add to the queue' : 'Send'} onClick={() => void send()} disabled={!text.trim() || sending || uploading > 0 || Boolean(blocked)}><Icon name="send" /></button>
        </div>
      </div>
      <div className="hint">
        <span>{blocked ?? (working ? 'The agent is working. Your message waits in the queue.' : <><button className="link" style={{ color: 'inherit' }} onClick={() => { setText('/'); setMenu('slash'); setSelected(0); area.current?.focus(); }}>/ words &amp; skills</button>{onAgent && <> · <button className="link" style={{ color: 'inherit' }} onClick={() => { setMenu('at'); setSelected(0); area.current?.focus(); }}>@ choose an agent</button></>}</>)}</span>
        <span className="row" style={{ gap: 4 }}><Icon name="lock" className="xs" />Changes need your approval</span>
      </div>
    </div>
  );
}
