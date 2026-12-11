// Chats the person already had with Claude Code and Codex in this project:
// a list to pick from and import, a search over imported messages, and one
// chat read in full. Imported text is shown as plain text, never as markup,
// and nothing on this page sends it to an agent.
import { useCallback, useEffect, useState } from 'react';
import { api, type ChatDetail, type ChatHit, type ChatMessage, type ChatSummary } from '../api';
import { Page } from '../components/Shell';
import { Banner, Empty, Skeleton, timeAgo } from '../components/ui';
import { Icon } from '../icons';
import { Link } from '../router';
import { useApp } from '../state';

const AGENT = { claude: 'Claude Code', codex: 'Codex' } as const;
const message = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);

function Search({ revision }: { revision: number }) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ChatHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setHits(null);
    setError(null);
    if (!query.trim()) return;
    // An answer for words the person has since changed must not show.
    let active = true;
    const timer = setTimeout(() => {
      api.searchChats(query.trim()).then(next => { if (active) setHits(next.hits); }, failure => { if (active) setError(message(failure)); });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  // Searched again after an import, so newly imported messages show without retyping.
  }, [query, revision]);
  return (
    <>
      <div className="row" style={{ marginBottom: 14 }}><Icon name="search" /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search imported chats" aria-label="Search imported chats" style={{ width: 320 }} /></div>
      {error && <Banner tone="bad" icon="alert">{error}</Banner>}
      {hits && hits.length === 0 && <p className="sm muted">No imported message holds that.</p>}
      {hits && hits.length > 0 && (
        <div className="list" style={{ marginBottom: 18 }}>{hits.map(hit => (
          <Link className="item" key={`${hit.chatId}-${hit.n}`} to={`/chats/${hit.chatId}#m${hit.n}`} style={{ textDecoration: 'none' }}>
            <span className="grow"><span className="sm">{hit.title}</span><br /><span className="xs muted">{hit.snippet}</span></span>
            <span className="xs muted">{AGENT[hit.agent]} · #{hit.n}</span>
          </Link>
        ))}</div>
      )}
    </>
  );
}

export function ChatsPage() {
  const { overview, noteOffline } = useApp();
  const [chats, setChats] = useState<ChatSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const load = useCallback(() => api.chats().then(next => setChats(next.chats), failure => { noteOffline(failure); setError(message(failure)); }), [noteOffline]);
  useEffect(() => { void load(); }, [load]);

  const toggle = (id: string) => setPicked(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const importPicked = async () => {
    setBusy(true);
    setError(null);
    try {
      const { imported, failed } = await api.importChats([...picked]);
      const removed = imported.reduce((sum, chat) => sum + chat.redacted, 0);
      setDone(`Imported ${imported.length} chat${imported.length === 1 ? '' : 's'}.${removed ? ` Removed ${removed} secret${removed === 1 ? '' : 's'} first.` : ''}`);
      if (failed.length) setError(`Could not import ${failed.map(failure => `${failure.title} (${failure.error})`).join('; ')}`);
      setPicked(new Set());
    } catch (failure) {
      setError(message(failure));
    } finally {
      // Refreshed whatever happened, so the list always shows what is stored.
      setRevision(next => next + 1);
      await load();
      setBusy(false);
    }
  };

  return (
    <Page crumb={overview?.project.name} title="Chats">
      <div className="page-head"><div><h2>Chats</h2><p>Your Claude Code and Codex chats in this project. Pick the ones to copy into ACP; their files are only read.</p></div></div>
      <Search revision={revision} />
      {error && <Banner tone="bad" icon="alert">{error}</Banner>}
      {done && <Banner tone="ok" icon="check">{done}</Banner>}
      {!chats && !error && <Skeleton rows={5} />}
      {chats && chats.length === 0 && <Empty icon="file" title="No chats found">Chats you have with Claude Code or Codex in this folder show here.</Empty>}
      {chats && chats.length > 0 && (
        <>
          <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 8 }}>
            <button className="primary" onClick={() => void importPicked()} disabled={busy || picked.size === 0} title="Secrets are removed before anything is stored">Import {picked.size || ''}</button>
          </div>
          <div className="tw"><table className="table"><thead><tr><th aria-label="Pick" /><th>Chat</th><th className="hide-sm">Agent</th><th className="hide-sm">Last active</th><th>In ACP</th></tr></thead><tbody>
            {chats.map(chat => (
              <tr key={chat.id}>
                <td><input type="checkbox" checked={picked.has(chat.id)} onChange={() => toggle(chat.id)} aria-label={`Pick ${chat.title}`} /></td>
                <td style={{ paddingLeft: chat.kind === 'helper' ? 28 : undefined }}>
                  {chat.kind === 'helper' && <span className="xs muted">helper · </span>}
                  {chat.imported ? <Link to={`/chats/${chat.id}`}>{chat.title}</Link> : chat.title}
                </td>
                <td className="hide-sm">{AGENT[chat.agent]}</td>
                <td className="hide-sm num">{timeAgo(chat.updatedAt ?? chat.startedAt)}</td>
                <td className="num">{chat.imported ? `${chat.messages} messages` : '—'}</td>
              </tr>
            ))}
          </tbody></table></div>
        </>
      )}
    </Page>
  );
}

function Message({ entry }: { entry: ChatMessage }) {
  const who = entry.kind === 'tool_call' ? `Tool call · ${entry.tool ?? 'tool'}` : entry.kind === 'tool_result' ? `Result${entry.tool ? ` · ${entry.tool}` : ''}` : entry.role === 'user' ? 'You' : entry.role === 'agent' ? 'Between agents' : 'Agent';
  const tool = entry.kind !== 'text';
  return (
    <div className="card" id={`m${entry.n}`} style={{ padding: 0, marginBottom: 8 }}>
      <div className="row xs muted" style={{ padding: '6px 12px' }}><span className="grow">{who}</span><span className="num">#{entry.n}{entry.at ? ` · ${timeAgo(entry.at)}` : ''}</span></div>
      <pre className={`textblock ${tool ? 'mono' : ''}`} style={{ whiteSpace: 'pre-wrap', maxHeight: tool ? 320 : undefined, overflow: 'auto' }}>{entry.text}</pre>
    </div>
  );
}

export function ChatPage({ id }: { id: string }) {
  const { overview, noteOffline } = useApp();
  const [detail, setDetail] = useState<ChatDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api.chat(id).then(setDetail, failure => { noteOffline(failure); setError(message(failure)); }); }, [id, noteOffline]);
  useEffect(() => { if (detail && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView(); }, [detail]);
  return (
    <Page crumb={overview?.project.name} title={detail?.chat.title ?? 'Chat'}>
      <p className="sm"><Link to="/chats">← Chats</Link></p>
      {error && <Banner tone="bad" icon="alert">{error}</Banner>}
      {!detail && !error && <Skeleton rows={6} />}
      {detail && (
        <>
          <div className="page-head"><div><h2>{detail.chat.title}</h2>
            <p>{AGENT[detail.chat.agent]} · {detail.chat.kind === 'helper' ? (detail.parent ? <>helper of <Link to={`/chats/${detail.parent.id}`}>{detail.parent.title}</Link></> : 'helper of a chat not imported yet') : 'main chat'} · {detail.messages.length} messages{detail.chat.redacted ? ` · ${detail.chat.redacted} secrets removed` : ''}</p></div></div>
          <p className="notice">Imported text, shown as data. ACP does not act on it. <span className="mono">{detail.chat.sourcePath}</span></p>
          {detail.helpers.length > 0 && <p className="sm">Helpers: {detail.helpers.map((helper, index) => <span key={helper.id}>{index ? ', ' : ''}<Link to={`/chats/${helper.id}`}>{helper.title}</Link></span>)}</p>}
          {detail.messages.map(entry => <Message key={entry.n} entry={entry} />)}
        </>
      )}
    </Page>
  );
}
