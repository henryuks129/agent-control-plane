// A new thread in the current project: pick an agent, say what to do.
import { useEffect, useState } from 'react';
import { api, type MessageContext, type ThreadMode } from '../api';
import { Composer } from '../components/Composer';
import { Top } from '../components/Shell';
import { agentForNewThread, agentState, startingModel } from '../../../src/app/agent-state';
import { keepModel, keptModel } from '../kept-model';
import { NotYetTried } from '../components/Pickers';
import { AgentMark, Banner, Symbol } from '../components/ui';
import { Icon } from '../icons';
import { Link, navigate } from '../router';
import { useApp } from '../state';

const STARTERS = ['Fix the failing test', 'Explain this project', 'Find dead code'];

export function NewThreadPage() {
  const { overview, agents, agentsLoading, agentsError, reloadThreads, noteOffline } = useApp();
  const ready = agents?.agents.filter(agent => agent.canStartThreads) ?? [];
  // Signed out counts: it can be picked, and is signed in when it is used.
  const pickable = agents?.agents.filter(agent => agentState(agent, undefined, true).usable) ?? [];
  const [wanted, setWanted] = useState<string | null>(() => localStorage.getItem('acp-agent'));
  const [mode, setMode] = useState<ThreadMode>(() => (localStorage.getItem('acp-mode') === 'edit' ? 'edit' : 'ask'));
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(() => window.innerWidth > 1000);

  useEffect(() => { document.title = 'acp · New thread'; }, []);
  // The remembered agent may have signed out since, or be unable to work read-only.
  const agent = agents ? agentForNewThread(agents.agents, wanted, mode)?.id ?? null : wanted;

  // Each agent has its own model names, so the last choice is kept for each.
  const info = agents?.agents.find(candidate => candidate.id === agent);
  const [, setKept] = useState(0);
  const model = info ? startingModel(info, keptModel(info.id)) : null;
  const chooseModel = (next: string | null) => { if (agent) keepModel(agent, next); setKept(count => count + 1); };
  const chooseAgent = (id: string) => { setWanted(id); localStorage.setItem('acp-agent', id); };
  const chooseMode = (next: ThreadMode) => { setMode(next); localStorage.setItem('acp-mode', next); };

  const send = async (request: string, context?: MessageContext) => {
    if (!agent) return false;
    setError(null);
    try {
      const thread = await api.start({ agent, request, mode, model: model ?? undefined, context });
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
    : agents && pickable.length === 0 ? 'No agent can start a thread yet. Set one up on the Agents page.'
    : agents && !agent ? 'No ready agent can work read-only. Switch to “Can edit”, or connect another on the Agents page.'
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
              {agents && pickable.length === 0 && <Banner tone="warn" icon="agents" action={<Link className="nav-item" to="/agents" style={{ width: 'auto' }}>Agents</Link>}>No agent is installed and ready.</Banner>}
              <div className="row" style={{ flexWrap: 'wrap' }}>{STARTERS.map(text => <button key={text} onClick={() => setDraft(text)}>{text}</button>)}</div>
            </div></div>
          </div>
          <Composer agents={agents?.agents ?? []} agent={agent} onAgent={chooseAgent} mode={mode} needs={mode} onMode={chooseMode} model={model} onModel={chooseModel} onSend={send} blocked={blocked} initial={draft} />
        </section>
        {panelOpen && (
          <aside className="panel open" aria-label="Agents">
            <div className="scroll">
              <div className="row"><div className="grow"><h2>Ready to work</h2><span className="xs muted">Who can take this thread.</span></div><button className="quiet icon-btn" onClick={() => setPanelOpen(false)} aria-label="Close panel"><Icon name="close" /></button></div>
              <h3>Agents</h3>
              {!agents && <p className="sm muted">{agentsError ?? 'Checking…'}</p>}
              {agents?.agents.filter(candidate => candidate.installed).map(candidate => ({ candidate, state: agentState(candidate, mode, true) })).map(({ candidate, state }) => (
                <button className="worker" key={candidate.id} disabled={!state.usable} title={state.fix} onClick={() => chooseAgent(candidate.id)} style={candidate.id === agent ? { background: 'transparent' } : undefined}>
                  <AgentMark agent={candidate.id} name={candidate.name} />
                  <span className="grow"><strong>{candidate.name}</strong>{!state.signIn && <span className="sub">{candidate.detail}</span>}{candidate.canStartThreads && candidate.notYetTried && <NotYetTried />}</span>
                  {candidate.id === agent ? <span className="state"><Icon name="check" />Chosen</span> : <span className={`state ${state.usable ? 'off' : 'wait'}`}>{state.label}</span>}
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
