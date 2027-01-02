import { needsThreadDetail, groupByTurn, coalesced } from '../thread-state';
// One live thread: the requests, the agent's messages and tool calls as they
// stream in, how each turn ended, and the agent panel.
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, subscribe, type AgentInfo, type Changes, type MessageContext, type RunEvent, type ThreadDetail, type ThreadQueue, type TurnContext } from '../api';
import { afterQueue, modelFor, modelName, startingModel } from '../../../src/app/agent-state';
import { isAgentError, turnProblem, type Explained } from '../../../src/app/failures';
import { newerQueue } from '../../../src/app/queue-view';
import { Composer } from '../components/Composer';
import { Problem } from '../components/Problem';
import { Queue } from '../components/Queue';
import { Top } from '../components/Shell';
import { AgentMark, AgentText, Banner, ContextChips, Empty, StateLabel, Symbol, timeAgo } from '../components/ui';
import { Icon } from '../icons';
import { keepModel, keptModel } from '../kept-model';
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

function Turn({ n, request, context, events, agent, info, live, last, thread }: { info: AgentInfo | undefined; n: number; request: string; context: TurnContext | null; events: RunEvent[]; agent: string | null; live: boolean; last: boolean; thread: ThreadDetail }) {
  const end = events.find(event => event.kind === 'status');
  const problem = turnProblem(events, agent ?? 'The agent');
  // Errors are told once, at the end of the turn, in words; here only what the agent said and did.
  const errors = [...new Set(events.filter(isAgentError).map(event => event.text.replace(/^error: /, '')))];
  const parts = blocks(events.filter(event => !isAgentError(event) && !problem?.repeated.includes(event.seq)));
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
        {!problem && errors.length > 0 && (
          <details className="tools"><summary>{errors.length === 1 ? 'A problem' : `${errors.length} problems`} along the way</summary>{errors.map(text => <pre className="raw" key={text}>{text}</pre>)}</details>
        )}
        {problem && <Problem problem={problem} agent={info} last={last} />}
        {!end && live && last && <div className="working"><span className="dot" />Working…</div>}
        {!end && !live && last && thread.status !== 'working' && parts.length === 0 && <p className="xs muted">No output was recorded for this turn.</p>}
        {end?.status === 'done' && (
          <div className="status-line"><Icon name="check" />Finished {timeAgo(end.at)}
            {last && thread.changedFiles > 0 && <Link className="link spacer" to={`/review/${thread.id}`}>Review {thread.changedFiles} changed {thread.changedFiles === 1 ? 'file' : 'files'}</Link>}
          </div>
        )}
        {end?.status === 'needs-you' && !problem && (
          <div className="event warn"><Icon name="alert" /><div className="grow">Needs you<small>{end.text.replace(/^needs you:\s*/, '')}</small></div></div>
        )}
        {end?.status === 'stopped' && (
          <div className="event"><Icon name="stop" /><div className="grow">Stopped by you<small>The worktree and branch are kept. Send a follow-up to carry on.</small></div></div>
        )}
      </div>
    </>
  );
}

function AgentPanel({ thread, agent, changes, problem, onClose }: { problem: Explained | null; thread: ThreadDetail; agent: AgentInfo | undefined; changes: Changes | null; onClose: () => void }) {
  const head = { working: 'Working', 'needs-you': 'Needs you', done: 'Work complete', stopped: 'Stopped' }[thread.status];
  const checkpoint = thread.checkpoint;
  const windows = agent?.usage.windows ?? [];
  return (
    <aside className="panel open" aria-label="Agent activity">
      <div className="scroll">
        <div className="row"><div className="grow"><h2>{head}</h2><span className="xs muted">{thread.status === 'done' ? 'Ready for your review.' : thread.status === 'working' ? 'Output streams into the thread.' : problem?.title ?? thread.reason ?? 'Kept at the last checkpoint.'}</span></div>
          <button className="quiet icon-btn" onClick={onClose} aria-label="Close panel"><Icon name="close" /></button></div>
        <h3>Working on this thread</h3>
        <div className="coord"><AgentMark agent={thread.agent} name={thread.agentName} /><div className="grow"><strong className="sm" style={{ fontWeight: 550 }}>{thread.agentName}{thread.model ? ` · ${modelName(agent, thread.model)}` : ''}</strong>
          <span className="xs muted" style={{ display: 'block' }}>{thread.mode === 'edit' ? 'Can edit its own worktree' : 'Read only'}</span></div><StateLabel status={thread.status} /></div>
        <p className="notice">One agent at a time. Pick another in the message box: it starts fresh with the earlier requests and the work so far.</p>

        <h3>Checkpoint</h3>
        {checkpoint ? (
          <div className="coord" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
            <span className="sm">{problem?.help ?? checkpoint.next}</span>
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
  const [picked, setPicked] = useState<{ agent: string; model: string } | null>(null);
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
    setThread(null); setEvents([]); setChanges(null); setError(null); setSendError(null); setNextAgent(null); setPicked(null);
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
  // A message sent now waits behind the running turn, or behind messages about to start.
  const waits = working || (queue.messages.length > 0 && !queue.paused);
  // By the time it starts, the thread is with the agent and model of the message before it.
  const ahead = waits ? afterQueue(thread, queue.messages) : thread;
  const target = nextAgent ?? ahead.agent;
  const targetName = agents?.agents.find(candidate => candidate.id === target)?.name ?? thread.agentName;
  const nextModel = modelFor(picked, target);
  // Another agent has its own model names, so it starts from the last one picked for it.
  const moving = target !== ahead.agent;
  const targetInfo = agents?.agents.find(candidate => candidate.id === target);
  const model = nextModel ?? (moving ? targetInfo ? startingModel(targetInfo, keptModel(target)) : null : ahead.model);
  const chooseModel = (next: string | null) => { setPicked(next ? { agent: target, model: next } : null); keepModel(target, next); };
  const setQueue = (next: ThreadQueue) => setThread(current => (current?.id === thread.id ? withQueue(current, current, next) : current));
  const send = async (text: string, context?: MessageContext) => {
    setSendError(null);
    try {
      const { queued: _queued, ...next } = await api.send(id, text, context, waits || target !== thread.agent ? target : undefined, (moving ? model : nextModel) ?? undefined);
      setThread(current => (current?.id === thread.id ? withQueue(current, { ...current, ...next }, next.queue) : current));
      setNextAgent(null); setPicked(null);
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
                <Turn key={turn.n} n={turn.n} request={turn.request} context={turn.context} events={byTurn.get(turn.n) ?? []} agent={turn.agentName} info={agents?.agents.find(candidate => candidate.id === turn.agent)}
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
          <Queue key={thread.id} thread={thread} onQueue={setQueue} />
          <Composer agents={agents?.agents ?? []} agent={target} onAgent={next => { setNextAgent(next); setPicked(null); }} needs={thread.mode} model={model} onModel={chooseModel} canClearModel={moving || !ahead.model} onSend={send} working={working} blocked={thread.decided ? `This change was ${thread.decided}, so the thread is closed. Start a new thread to carry on.` : null} onStop={() => void stop()} placeholder={waits ? `Queue a message for ${targetName}…` : `Follow up with ${targetName}…`} />
        </section>
        {panelOpen && <AgentPanel thread={thread} agent={agent} changes={changes} problem={turnProblem(byTurn.get(thread.turns) ?? [], thread.agentName)} onClose={() => setPanelOpen(false)} />}
      </div>
    </>
  );
}
