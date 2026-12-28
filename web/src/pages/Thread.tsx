import { needsThreadDetail, groupByTurn, coalesced } from '../thread-state';
// One live thread: the requests, the agent's messages and tool calls as they
// stream in, how each turn ended, and the agent panel.
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, subscribe, type AgentInfo, type Changes, type MessageContext, type RunEvent, type ThreadDetail, type ThreadQueue, type TurnContext } from '../api';
import { newerQueue } from '../../../src/app/queue-view';
import { Composer } from '../components/Composer';
import { PlanCard } from '../components/Plan';
import { QuestionCard } from '../components/Question';
import { Queue } from '../components/Queue';
import { Top } from '../components/Shell';
import { AgentMark, AgentText, Banner, ContextChips, Empty, StateLabel, Symbol, timeAgo } from '../components/ui';
import { Icon } from '../icons';
import { Link, navigate } from '../router';
import { useApp } from '../state';

type Block = { kind: 'message' | 'error'; text: string; seq: number } | { kind: 'tools'; items: RunEvent[]; seq: number };

/** Messages stay as they are; a run of tool calls between them folds into one group. */
function blocks(events: RunEvent[]): Block[] {
  const out: Block[] = [];
  for (const event of events) {
    if (event.kind === 'action') {
      const last = out.at(-1);
      if (last?.kind === 'tools') last.items.push(event);
      else out.push({ kind: 'tools', items: [event], seq: event.seq });
    } else if (event.kind === 'message' || event.kind === 'error') {
      out.push({ kind: event.kind, text: event.text, seq: event.seq });
    }
  }
  return out;
}

function Turn({ n, request, context, events, agent, live, last, thread }: { n: number; request: string; context: TurnContext | null; events: RunEvent[]; agent: string | null; live: boolean; last: boolean; thread: ThreadDetail }) {
  const end = events.find(event => event.kind === 'status');
  const parts = blocks(events);
  return (
    <>
      <div className="msg user"><p style={{ whiteSpace: 'pre-wrap' }}>{request}</p>{context && <ContextChips context={context} />}</div>
      <div className="msg">
        <div className="by"><Symbol size={20} /><strong>acp</strong>{agent ? `${agent} · ` : ''}turn {n}</div>
        {parts.map(part => part.kind === 'tools' ? (
          <details className="tools" key={part.seq} open={live && last && part === parts.at(-1)}>
            <summary>{part.items.length} {part.items.length === 1 ? 'step' : 'steps'}</summary>
            {part.items.map(item => <div className="tool" key={item.seq}><Icon name={item.text.startsWith('$') ? 'chev' : 'file'} />{item.text}</div>)}
          </details>
        ) : <AgentText key={part.seq} text={part.text} error={part.kind === 'error'} />)}
        {!end && live && last && <div className="working"><span className="dot" />Working…</div>}
        {!end && !live && last && thread.status !== 'working' && parts.length === 0 && <p className="xs muted">No output was recorded for this turn.</p>}
        {end?.status === 'done' && (
          <div className="status-line"><Icon name="check" />{end.text === 'asked you a question' ? 'Asked you a question' : end.text === 'wrote a plan' ? 'Wrote a plan' : 'Finished'} {timeAgo(end.at)}
            {last && thread.changedFiles > 0 && <Link className="link spacer" to={`/review/${thread.id}`}>Review {thread.changedFiles} changed {thread.changedFiles === 1 ? 'file' : 'files'}</Link>}
          </div>
        )}
        {end?.status === 'needs-you' && (
          <div className="event warn"><Icon name="alert" /><div className="grow">Needs you<small>{end.text.replace(/^needs you:\s*/, '')}</small></div></div>
        )}
        {end?.status === 'stopped' && (
          <div className="event"><Icon name="stop" /><div className="grow">Stopped by you<small>The worktree and branch are kept. Send a follow-up to carry on.</small></div></div>
        )}
      </div>
    </>
  );
}

function AgentPanel({ thread, agent, changes, onClose }: { thread: ThreadDetail; agent: AgentInfo | undefined; changes: Changes | null; onClose: () => void }) {
  const head = thread.question ? 'Needs your answer' : thread.plan === 'ready' ? 'Plan ready' : { working: 'Working', 'needs-you': 'Needs you', done: 'Work complete', stopped: 'Stopped' }[thread.status];
  const checkpoint = thread.checkpoint;
  const windows = agent?.usage.windows ?? [];
  return (
    <aside className="panel open" aria-label="Agent activity">
      <div className="scroll">
        <div className="row"><div className="grow"><h2>{head}</h2><span className="xs muted">{thread.status === 'done' ? 'Ready for your review.' : thread.status === 'working' ? 'Output streams into the thread.' : thread.plan === 'ready' ? 'Nothing changes until you go ahead.' : thread.reason ?? 'Kept at the last checkpoint.'}</span></div>
          <button className="quiet icon-btn" onClick={onClose} aria-label="Close panel"><Icon name="close" /></button></div>
        <h3>Working on this thread</h3>
        <div className="coord"><AgentMark agent={thread.agent} name={thread.agentName} /><div className="grow"><strong className="sm" style={{ fontWeight: 550 }}>{thread.agentName}{thread.model ? ` · ${thread.model}` : ''}</strong>
          <span className="xs muted" style={{ display: 'block' }}>{thread.mode === 'edit' ? 'Can edit its own worktree' : thread.plan ? 'Read only until you go ahead' : 'Read only'}</span></div><StateLabel thread={thread} /></div>
        <p className="notice">One agent at a time. Pick another in the message box: it starts fresh with the earlier requests and the work so far.</p>

        <h3>Checkpoint</h3>
        {checkpoint ? (
          <div className="coord" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
            <span className="sm">{checkpoint.next}</span>
            <span className="xs muted">Turn {checkpoint.turn} · {checkpoint.commits} {checkpoint.commits === 1 ? 'commit' : 'commits'} · {timeAgo(checkpoint.at)}</span>
            <span className="xs muted mono" style={{ wordBreak: 'break-all' }}>{checkpoint.branch}</span>
          </div>
        ) : <p className="sm muted" style={{ margin: 0 }}>Written when the first turn ends.</p>}

        <h3>Changes {changes?.files.length ? <Link className="link" to={`/review/${thread.id}`}>Review</Link> : null}</h3>
        {!changes && <p className="sm muted" style={{ margin: 0 }}>Reading…</p>}
        {changes && !changes.available && <p className="sm muted" style={{ margin: 0 }}>The worktree is gone.</p>}
        {changes?.available && changes.files.length === 0 && <p className="sm muted" style={{ margin: 0 }}>No changes yet.</p>}
        {changes?.files.slice(0, 12).map(file => (
          <div className="layer" key={file.path}><span className="mono grow" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }} title={file.path}>{file.path}</span>
            {file.binary ? <span className="xs muted">binary</span> : <span className="mono num" style={{ fontSize: 12 }}><span className="diff-add">+{file.added}</span> <span className="diff-del">−{file.removed}</span></span>}</div>
        ))}
        {changes && changes.files.length > 12 && <p className="xs muted">and {changes.files.length - 12} more</p>}

        <h3>Plan usage <Link className="link" to="/agents">All usage</Link></h3>
        {!agent && <p className="sm muted" style={{ margin: 0 }}>Not checked yet.</p>}
        {agent && windows.length === 0 && <p className="sm muted" style={{ margin: 0 }}>{agent.name} has not reported plan usage. Unknown, not unlimited.</p>}
        {windows.map(window => (
          <Fragment key={window.window}>
            <div className="kv"><b>{window.window === 'week' ? 'Weekly' : window.window}</b><span className="num">{Math.max(0, Math.round(100 - window.usedPercent))}% left</span></div>
            <div className={`meter ${window.usedPercent >= 85 ? 'warn' : ''}`}><span style={{ width: `${Math.min(100, window.usedPercent)}%` }} /></div>
          </Fragment>
        ))}
        <div className="context-link"><Icon name="memory" /><span className="grow">Same memory for every agent.</span><Link className="link" to="/memory">View</Link></div>
      </div>
    </aside>
  );
}

/** `next` with the newer of the queue the page shows and `queue`. */
const withQueue = (shown: ThreadDetail | null, next: ThreadDetail, queue: ThreadQueue): ThreadDetail =>
  ({ ...next, queue: shown?.id === next.id ? newerQueue(shown.queue, queue) : queue });

export function ThreadPage({ id }: { id: string }) {
  const { overview, agents, reloadThreads, noteOffline } = useApp();
  const [thread, setThread] = useState<ThreadDetail | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [live, setLive] = useState(true);
  const [changes, setChanges] = useState<Changes | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(() => window.innerWidth > 1000);
  // The agent the next follow-up goes to, when the person picked another one.
  const [nextAgent, setNextAgent] = useState<string | null>(null);
  const [planFirst, setPlanFirst] = useState(false);
  // Loads can finish out of order; only the latest one is shown.
  const generation = useRef(0);
  const loadedTurns = useRef<number | null>(null);
  // Status and turn count the last good load saw, and the latest a summary asked for.
  const loadedKey = useRef('');
  const wantedKey = useRef('');

  // One detail load at a time, and one more after it if a summary asked meanwhile (coalesced).
  const load = useMemo(() => coalesced(async () => {
    const mine = ++generation.current;
    const latest = () => mine === generation.current;
    try {
      const next = await api.thread(id);
      if (!latest()) return;
      loadedTurns.current = next.turnsList.length;
      loadedKey.current = `${next.status}|${next.turnsList.length}`;
      setThread(current => withQueue(current, next, next.queue));
      setError(null);
      api.changes(id).then(found => { if (latest()) setChanges(found); }, () => { if (latest()) setChanges(null); });
    } catch (failure) {
      if (!latest()) return;
      noteOffline(failure);
      // A failed refresh keeps the detail already shown; the error page is only for a thread never loaded.
      if (loadedTurns.current === null) setError(failure instanceof ApiError ? failure : new ApiError(0, String(failure)));
    }
  }, () => wantedKey.current !== loadedKey.current), [id, noteOffline]);

  useEffect(() => {
    loadedTurns.current = null;
    loadedKey.current = ''; wantedKey.current = '';
    setThread(null); setEvents([]); setChanges(null); setError(null); setSendError(null); setNextAgent(null); setPlanFirst(false);
    void load();
    let lastStatus = '';
    return subscribe(id, message => {
      if (message.type === 'event') {
        setEvents(current => (current.some(event => event.seq === message.event.seq) ? current : [...current, message.event]));
      } else {
        const key = `${message.thread.status}|${message.thread.turns}`;
        setThread(current => current && withQueue(current, { ...current, ...message.thread }, message.queue));
        if (needsThreadDetail(loadedTurns.current, message.thread.turns) || (lastStatus && key !== lastStatus)) { wantedKey.current = key; void load(); void reloadThreads(); }
        lastStatus = key;
      }
    }, setLive);
  }, [id, load, reloadThreads]);

  useEffect(() => { if (thread) document.title = `acp · ${thread.name}`; }, [thread]);

  const byTurn = useMemo(() => groupByTurn(events), [events]);

  if (error) {
    const missing = error.status === 404;
    return (
      <><Top crumb={overview?.project.name} title={missing ? 'Thread not found' : 'Could not open this thread'} />
        <div className="body"><section className="main scroll"><div className="page">
          <Empty icon={missing ? 'search' : 'alert'} title={missing ? 'No thread with this id in this project' : 'acp could not read this thread'} action={<button onClick={() => navigate('/')}>Start a new thread</button>}>{error.message}</Empty>
        </div></section></div></>
    );
  }
  if (!thread) {
    return <><Top crumb={overview?.project.name} title="Loading…" /><div className="body"><section className="main scroll"><div className="convo"><span className="skel" style={{ display: 'block', height: 60, width: '60%', marginLeft: 'auto' }} /><span className="skel" style={{ display: 'block', height: 14, width: '70%', marginTop: 26 }} /><span className="skel" style={{ display: 'block', height: 14, width: '50%', marginTop: 10 }} /></div></section></div></>;
  }

  const agent = agents?.agents.find(candidate => candidate.id === thread.agent);
  const working = thread.status === 'working';
  const noEvents = events.length === 0 && !working;
  const { queue } = thread;
  // A message sent now waits behind the running turn, an open question, or behind messages about to start.
  const waits = working || thread.question !== null || (queue.messages.length > 0 && !queue.paused && thread.plan !== 'ready');
  // A thread already planning goes on planning, and a message that waits cannot ask for a plan.
  const canPlan = !waits && !thread.plan;
  // By the time it starts, the thread is with the agent of the message before it.
  const target = nextAgent ?? (waits ? queue.messages.at(-1)?.agent : undefined) ?? thread.agent;
  const targetName = agents?.agents.find(candidate => candidate.id === target)?.name ?? thread.agentName;
  const setQueue = (next: ThreadQueue) => setThread(current => (current?.id === thread.id ? withQueue(current, current, next) : current));
  const send = async (text: string, context?: MessageContext) => {
    setSendError(null);
    try {
      const { queued: _queued, ...next } = await api.send(id, text, context, waits || target !== thread.agent ? target : undefined, canPlan && planFirst);
      setThread(current => (current?.id === thread.id ? withQueue(current, { ...current, ...next }, next.queue) : current));
      setNextAgent(null);
      setPlanFirst(false);
      void reloadThreads();
      return true;
    } catch (failure) {
      noteOffline(failure);
      setSendError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
  };
  const stop = async () => {
    try { const next = await api.stop(id, thread.turns); setThread(current => (current?.id === thread.id ? { ...current, ...next } : current)); void reloadThreads(); } catch (failure) { setSendError(failure instanceof Error ? failure.message : String(failure)); }
  };

  return (
    <>
      <Top crumb={overview?.project.name} title={thread.name} actions={<>
        {thread.changedFiles > 0 && <Link className="nav-item" to={`/review/${thread.id}`} style={{ width: 'auto', border: '1px solid var(--line)', fontSize: 12 }}><Icon name="branch" /><span className="lbl">Changes</span> {thread.changedFiles}</Link>}
        <button className={panelOpen ? 'on' : ''} onClick={() => setPanelOpen(open => !open)} aria-pressed={panelOpen}><Icon name="agents" /><span className="lbl">Agents</span> 1</button>
      </>} />
      <div className={`body ${panelOpen ? 'with-panel' : ''}`}>
        <section className="main" style={{ minWidth: 0 }}>
          <div className="scroll" style={{ flex: 1 }}>
            <div className="convo">
              {!live && <Banner tone="warn" icon="wifi">Live updates paused. Reconnecting; what is shown is what arrived before.</Banner>}
              {thread.turnsList.map((turn, index) => (
                <Turn key={turn.n} n={turn.n} request={turn.request} context={turn.context} events={byTurn.get(turn.n) ?? []} agent={turn.agentName}
                  live={working} last={index === thread.turnsList.length - 1} thread={thread} />
              ))}
              {noEvents && thread.checkpoint?.lastMessage && (
                <div className="msg"><div className="by"><Symbol size={20} /><strong>acp</strong>From the last checkpoint</div><AgentText text={thread.checkpoint.lastMessage} />
                  <p className="xs muted">This thread ran before live events were recorded. Its full output: <code className="cmd">acp follow {thread.name}</code></p></div>
              )}
              {thread.decided && (
                <div className="event"><Icon name={thread.decided === 'approved' ? 'check' : 'close'} /><div className="grow">{thread.decided === 'approved' ? 'You approved these changes' : 'You rejected these changes'}<small>{thread.decided === 'approved' ? 'They were written to your project. acp did not commit them.' : 'Nothing was applied.'}</small></div><Link className="link" to={`/review/${thread.id}`}>Details</Link></div>
              )}
              {sendError && <Banner tone="bad" icon="alert">{sendError}</Banner>}
            </div>
          </div>
          {thread.question && !thread.decided && <QuestionCard key={thread.question.id} thread={thread} onStop={() => void stop()}
            onAnswered={next => { setThread(current => (current?.id === thread.id ? { ...current, ...next } : current)); void reloadThreads(); }} />}
          {thread.plan === 'ready' && !thread.decided && <PlanCard key={thread.turns} thread={thread}
            onGoing={next => { setThread(current => (current?.id === thread.id ? { ...current, ...next } : current)); void reloadThreads(); }} />}
          <Queue key={thread.id} thread={thread} onQueue={setQueue} />
          <Composer agents={agents?.agents ?? []} agent={target} onAgent={setNextAgent} planFirst={canPlan && planFirst} onPlanFirst={canPlan ? setPlanFirst : undefined} onSend={send} working={working} blocked={thread.decided ? `This change was ${thread.decided}, so the thread is closed. Start a new thread to carry on.` : null} onStop={() => void stop()} placeholder={waits ? `Queue a message for ${targetName}…` : thread.plan === 'ready' ? 'Say what to change in the plan…' : `Follow up with ${targetName}…`} />
        </section>
        {panelOpen && <AgentPanel thread={thread} agent={agent} changes={changes} onClose={() => setPanelOpen(false)} />}
      </div>
    </>
  );
}
