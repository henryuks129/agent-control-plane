// A new thread in the current project: pick an agent, say what to do.
import { useEffect, useState } from 'react';
import { api, type MessageContext, type ThreadMode } from '../api';
import { Composer } from '../components/Composer';
import { Top } from '../components/Shell';
import { agentState } from '../../../src/app/agent-state';
import { NotYetTried } from '../components/Pickers';
import { AgentMark, Banner, Symbol } from '../components/ui';
import { Icon } from '../icons';
import { Link, navigate } from '../router';
import { useApp } from '../state';

const STARTERS = ['Fix the failing test', 'Explain this project', 'Find dead code'];

export function NewThreadPage() {
  const { overview, agents, agentsLoading, agentsError, reloadThreads, noteOffline } = useApp();
  const ready = agents?.agents.filter(agent => agent.canStartThreads) ?? [];
  const [agent, setAgent] = useState<string | null>(() => localStorage.getItem('acp-agent'));
  const [mode, setMode] = useState<ThreadMode>(() => (localStorage.getItem('acp-mode') === 'edit' ? 'edit' : 'ask'));
  const [model, setModel] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(() => window.innerWidth > 1000);

  useEffect(() => { document.title = 'acp · New thread'; }, []);
  // The remembered agent may have signed out since; fall back to one that can start.
  useEffect(() => {
    if (!agents) return;
    if (!agent || !ready.some(candidate => candidate.id === agent)) setAgent(ready[0]?.id ?? null);
  }, [agents]); // eslint-disable-line react-hooks/exhaustive-deps

  // Each agent has its own model names, so the last choice is kept for each.
  const models = agents?.agents.find(candidate => candidate.id === agent)?.models;
  useEffect(() => {
    const kept = agent ? localStorage.getItem(`acp-model:${agent}`) : null;
    setModel(kept && models && !models.some(item => item.id === kept) ? null : kept);
  }, [agent, models]);
  // An agent with no read-only mode is only ever asked to edit; the message box says so.
  const threadModes = agents?.agents.find(candidate => candidate.id === agent)?.threadModes ?? [];
  const usedMode: ThreadMode = threadModes.length && !threadModes.includes(mode) ? 'edit' : mode;

  const chooseModel = (next: string | null) => {
    setModel(next);
    if (next) localStorage.setItem(`acp-model:${agent}`, next); else localStorage.removeItem(`acp-model:${agent}`);
  };
  const chooseAgent = (id: string) => { setAgent(id); localStorage.setItem('acp-agent', id); };
  const chooseMode = (next: ThreadMode) => { setMode(next); localStorage.setItem('acp-mode', next); };

  const send = async (request: string, context?: MessageContext) => {
    if (!agent) return false;
    setError(null);
    try {
      const thread = await api.start({ agent, request, mode: usedMode, model: model ?? undefined, context });
      await reloadThreads();
      navigate(`/threads/${thread.id}`);
      return true;
    } catch (failure) {
      noteOffline(failure);
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
  };

  const blocked = agentsLoading && !agents ? 'Checking which agents are ready…'
    : agentsError && !agents ? `Could not check the agents: ${agentsError}`
    : agents && ready.length === 0 ? 'No agent can start a thread yet. Connect one on the Agents page.'
    : null;

  return (
    <>
      <Top crumb={overview?.project.name} title="New thread" actions={<button className={panelOpen ? 'on' : ''} onClick={() => setPanelOpen(open => !open)} aria-pressed={panelOpen}><Icon name="agents" /><span className="lbl">Agents</span> {ready.length}</button>} />
      <div className={`body ${panelOpen ? 'with-panel' : ''}`}>
        <section className="main" style={{ minWidth: 0 }}>
          <div className="scroll" style={{ flex: 1 }}>
            <div className="center"><div className="hero" style={{ maxWidth: 560 }}>
              <Symbol size={36} />
              <h2>What should we build in {overview?.project.name ?? 'this project'}?</h2>
              <p>The agent works in its own worktree. Nothing reaches your project until you approve it.</p>
              {error && <Banner tone="bad" icon="alert">{error}</Banner>}
              {agents && ready.length === 0 && <Banner tone="warn" icon="agents" action={<Link className="nav-item" to="/agents" style={{ width: 'auto' }}>Agents</Link>}>No agent is signed in and ready.</Banner>}
              <div className="row" style={{ flexWrap: 'wrap' }}>{STARTERS.map(text => <button key={text} onClick={() => setDraft(text)}>{text}</button>)}</div>
            </div></div>
          </div>
          <Composer agents={agents?.agents ?? []} agent={agent} onAgent={chooseAgent} mode={usedMode} onMode={chooseMode} model={model} onModel={chooseModel} onSend={send} blocked={blocked} initial={draft} />
        </section>
        {panelOpen && (
          <aside className="panel open" aria-label="Agents">
            <div className="scroll">
              <div className="row"><div className="grow"><h2>Ready to work</h2><span className="xs muted">Who can take this thread.</span></div><button className="quiet icon-btn" onClick={() => setPanelOpen(false)} aria-label="Close panel"><Icon name="close" /></button></div>
              <h3>Agents</h3>
              {!agents && <p className="sm muted">{agentsError ?? 'Checking…'}</p>}
              {agents?.agents.filter(candidate => candidate.installed).map(candidate => (
                <button className="worker" key={candidate.id} disabled={!candidate.canStartThreads} onClick={() => chooseAgent(candidate.id)} style={candidate.id === agent ? { background: 'transparent' } : undefined}>
                  <AgentMark agent={candidate.id} name={candidate.name} />
                  <span className="grow"><strong>{candidate.name}</strong><span className="sub">{candidate.detail}</span>{candidate.canStartThreads && candidate.notYetTried && <NotYetTried />}</span>
                  {candidate.id === agent ? <span className="state"><Icon name="check" />Chosen</span> : <span className={`state ${candidate.canStartThreads ? 'off' : 'wait'}`}>{agentState(candidate).label}</span>}
                </button>
              ))}
              {agents && agents.agents.every(candidate => !candidate.installed) && <p className="sm muted">No agents installed on this computer.</p>}
              <div className="context-link"><Icon name="memory" /><span className="grow">Every agent gets the same project memory.</span><Link className="link" to="/memory">View</Link></div>
            </div>
          </aside>
        )}
      </div>
    </>
  );
}
