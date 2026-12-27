// The agents on this computer: installed, signed in, models, and each plan's
// own usage readings. Sign-in happens in the person's terminal, in the
// maker's own tool; the app hands over the command.
import { useState } from 'react';
import { api, type AgentInfo } from '../api';
import { Page } from '../components/Shell';
import { AgentMark, Banner, Empty, Skeleton, timeAgo } from '../components/ui';
import { Icon } from '../icons';
import { useApp } from '../state';
import { StepButton } from '../components/StepButton';
import { hints, isDesktop, type Hint } from '../hints';

const PILL: Record<AgentInfo['readiness'], [string, string]> = {
  ready: ['ok', 'Ready'], 'signed-out': ['warn', 'Signed out'], 'not-installed': ['', 'Not installed'], unchecked: ['', 'Sign-in not checked'],
};

function Usage({ agent }: { agent: AgentInfo }) {
  if (!agent.installed) return null;
  if (agent.usage.windows.length === 0) return <p className="xs muted" style={{ margin: '10px 0 0' }}>No plan usage reported. Unknown, not unlimited.</p>;
  return (
    <div className="grid g2" style={{ marginTop: 12 }}>
      {agent.usage.windows.map(window => (
        <div key={window.window}>
          <div className="kv"><span>{window.window === 'week' ? 'Weekly' : window.window === '5h' ? '5-hour window' : window.window}</span><b className="num">{Math.round(window.usedPercent)}% used</b></div>
          <div className={`meter ${window.usedPercent >= 100 ? 'bad' : window.usedPercent >= 85 ? 'warn' : ''}`}><span style={{ width: `${Math.min(100, window.usedPercent)}%` }} /></div>
          <div className="xs muted" style={{ marginTop: 4 }}>{window.resetsAt ? `Resets ${timeAgo(window.resetsAt)}` : 'Reset time not reported'} · read {timeAgo(window.checkedAt)}</div>
        </div>
      ))}
    </div>
  );
}

function Card({ agent }: { agent: AgentInfo }) {
  const desktop = isDesktop();
  const [connect, setConnect] = useState<{ hint: Hint; steps: string | null } | null>(null);
  const [installNote, setInstallNote] = useState<Hint | null>(null);
  const [pill, label] = PILL[agent.readiness];
  // In the desktop app Connect opens the agent's own sign-in in a terminal window; the command shows only if none could open.
  const ask = async () => {
    try {
      const reply = await api.connect(agent.id, desktop);
      setConnect({ hint: desktop && !reply.opened ? hints.noTerminal(reply.command) : hints.signIn(desktop, agent.name, reply.command), steps: reply.steps });
    } catch { setConnect({ hint: desktop ? { text: `acp could not open ${agent.name}'s sign-in. Press Connect to try again.` } : hints.signIn(false, agent.name, agent.connectCommand), steps: null }); }
  };
  const install = async () => { const reply = await api.install(agent.id); setInstallNote(reply.opened ? { text: 'The installer is running in a terminal window. When it ends, press Check again.' } : hints.noTerminal(reply.command)); };
  const single = hints.singleRuns(desktop, agent.id);
  const toInstall = hints.install(desktop, agent.install);
  return (
    <div className="card">
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <AgentMark agent={agent.id} name={agent.name} size="lg" />
        <div className="grow"><strong style={{ fontWeight: 600 }}>{agent.name}</strong>
          <div className="xs muted">{agent.installed ? <>{agent.detail}{agent.version && <> · <span className="mono">{agent.version}</span></>}</> : 'Not on this computer'}</div></div>
        <span className={`pill ${pill}`}>{label}</span>
        {agent.installed && agent.readiness !== 'ready' && <button className="quiet" style={{ fontSize: 12 }} onClick={() => void ask()}>Connect</button>}
      </div>
      {agent.installed && agent.readiness === 'ready' && !agent.canStartThreads && <p className="xs muted" style={{ margin: '8px 0 0' }}>{single.text}{single.command && <> (<span className="mono">{single.command}</span>)</>}</p>}
      {!agent.installed && <p className="xs muted row" style={{ margin: '8px 0 0', gap: 8 }}>{toInstall.text} {toInstall.command ? <code className="cmd">{toInstall.command}</code> : <StepButton small action="install-agent" work={install} />}</p>}
      {installNote && <p className="xs muted" style={{ margin: '6px 0 0' }}>{installNote.text}{installNote.command && <> <code className="cmd">{installNote.command}</code></>}</p>}
      {connect && (
        <div className="coord" style={{ marginTop: 10, flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
          <span className="sm">{connect.hint.text}</span>
          {connect.hint.command && <code className="cmd">{connect.hint.command}</code>}
          {connect.steps && <span className="xs muted">{connect.steps}</span>}
        </div>
      )}
      {agent.models && agent.models.length > 0 && (
        <div style={{ marginTop: 10, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {agent.models.slice(0, 12).map(model => <span className="pill" key={model.id}>{model.id}{model.free ? ' · free' : ''}</span>)}
          {agent.models.length > 12 && <span className="pill">+{agent.models.length - 12} more</span>}
        </div>
      )}
      <Usage agent={agent} />
    </div>
  );
}

export function AgentsPage() {
  const { agents, agentsLoading, agentsError, reloadAgents, setAgents, noteOffline } = useApp();
  const [usageBusy, setUsageBusy] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const refreshUsage = async () => {
    setUsageBusy(true); setUsageError(null);
    try { setAgents(await api.refreshUsage()); } catch (failure) { noteOffline(failure); setUsageError(failure instanceof Error ? failure.message : String(failure)); } finally { setUsageBusy(false); }
  };
  const installed = agents?.agents.filter(agent => agent.installed) ?? [];
  const others = agents?.agents.filter(agent => !agent.installed) ?? [];
  return (
    <Page crumb="Workspace" title="Agents" actions={<>
      <button className="quiet" onClick={() => void refreshUsage()} disabled={usageBusy}><Icon name="refresh" /><span className="lbl">{usageBusy ? 'Asking…' : 'Refresh usage'}</span></button>
      <button onClick={() => void reloadAgents(true)} disabled={agentsLoading}><Icon name="refresh" /><span className="lbl">{agentsLoading ? 'Checking…' : 'Check again'}</span></button>
    </>}>
      <div className="page-head"><div><h2>Agents</h2><p>Your agents, their sign-in, and how much of each plan is left.{agents && <> Checked {timeAgo(agents.checkedAt)}.</>}</p></div></div>
      {usageError && <Banner tone="bad" icon="alert">Could not refresh usage: {usageError}</Banner>}
      {agentsError && <Banner tone="bad" icon="alert">Could not check the agents: {agentsError}</Banner>}
      {!agents && agentsLoading && <Skeleton rows={4} />}
      {agents && installed.length === 0 && <Empty icon="agents" title="No agents found" action={isDesktop() ? <button onClick={() => setShowAll(true)}>Show agents to install</button> : <code className="cmd">{hints.install(false, agents.agents.find(agent => agent.id === 'codex')?.install ?? '').command}</code>}>Install one, then check again.</Empty>}
      <div className="grid">{installed.map(agent => <Card key={agent.id} agent={agent} />)}</div>
      {others.length > 0 && (
        <>
          <div className="section-title">Not installed <button className="link" onClick={() => setShowAll(value => !value)}>{showAll ? 'Hide' : `Show ${others.length}`}</button></div>
          {showAll && <div className="grid">{others.map(agent => <Card key={agent.id} agent={agent} />)}</div>}
        </>
      )}
      {(note => <p className="xs muted" style={{ marginTop: 12 }}>{note.text}{note.command && <> <span className="mono">{note.command}</span></>}</p>)(hints.usageNote(isDesktop()))}
    </Page>
  );
}
