// The agents on this computer: installed, signed in, models, and each plan's
// own usage readings. Sign-in happens in the person's terminal, in the
// maker's own tool; the app hands over the command.
import { useState } from 'react';
import { api, type AgentInfo } from '../api';
import { Page } from '../components/Shell';
import { AgentMark, Banner, Empty, Skeleton, timeAgo } from '../components/ui';
import { Icon } from '../icons';
import { useApp } from '../state';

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
  const [connect, setConnect] = useState<{ command: string; steps: string | null } | null>(null);
  const [pill, label] = PILL[agent.readiness];
  const ask = async () => { try { setConnect(await api.connect(agent.id)); } catch { setConnect({ command: agent.connectCommand, steps: null }); } };
  return (
    <div className="card">
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <AgentMark agent={agent.id} name={agent.name} size="lg" />
        <div className="grow"><strong style={{ fontWeight: 600 }}>{agent.name}</strong>
          <div className="xs muted">{agent.installed ? <>{agent.detail}{agent.version && <> · <span className="mono">{agent.version}</span></>}</> : 'Not on this computer'}</div></div>
        <span className={`pill ${pill}`}>{label}</span>
        {agent.installed && agent.readiness !== 'ready' && <button className="quiet" style={{ fontSize: 12 }} onClick={() => void ask()}>Connect</button>}
      </div>
      {agent.installed && agent.readiness === 'ready' && !agent.canStartThreads && <p className="xs muted" style={{ margin: '8px 0 0' }}>Ready for single runs (<span className="mono">acp run {agent.id}</span>). Threads work with Claude Code, Codex and OpenCode for now.</p>}
      {!agent.installed && <p className="xs muted" style={{ margin: '8px 0 0' }}>Install with <code className="cmd">{agent.install}</code></p>}
      {connect && (
        <div className="coord" style={{ marginTop: 10, flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
          <span className="sm">Run this in your terminal. It opens {agent.name}'s own sign-in; acp never sees your password.</span>
          <code className="cmd">{connect.command}</code>
          {connect.steps && <span className="xs muted">{connect.steps}</span>}
          <span className="xs muted">Then press Check again.</span>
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
      {agents && installed.length === 0 && <Empty icon="agents" title="No agents found" action={<code className="cmd">npm install -g @openai/codex</code>}>Install one, then check again.</Empty>}
      <div className="grid">{installed.map(agent => <Card key={agent.id} agent={agent} />)}</div>
      {others.length > 0 && (
        <>
          <div className="section-title">Not installed <button className="link" onClick={() => setShowAll(value => !value)}>{showAll ? 'Hide' : `Show ${others.length}`}</button></div>
          {showAll && <div className="grid">{others.map(agent => <Card key={agent.id} agent={agent} />)}</div>}
        </>
      )}
      <p className="xs muted" style={{ marginTop: 12 }}>Usage is each maker's own reading of your plan. Codex reports it when asked; Claude Code reports it through its status line (<span className="mono">acp usage --statusline</span>); OpenCode has no plan limits.</p>
    </Page>
  );
}
