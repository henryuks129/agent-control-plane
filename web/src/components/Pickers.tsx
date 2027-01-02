// The message box's two pickers: which agent, and which of its models.
import { useState } from 'react';
import type { AgentInfo } from '../api';
import { agentState, groupModels } from '../../../src/app/agent-state';
import { Link } from '../router';
import { SignIn } from './SignIn';
import { AgentMark } from './ui';

// Long lists stay quick to open; the search reaches the rest.
const SHOWN = 40;

/** "Not yet tried": acp follows the maker's documentation, but has not finished a turn with the real agent. */
export function NotYetTried() {
  return <span className="pill warn" title="Built from its maker's documentation. acp has not finished a turn with the real agent yet.">Not yet tried</span>;
}

/** The agents that can take this thread, for the keyboard and the menu alike. */
export const usableAgents = (agents: AgentInfo[], needs?: 'ask' | 'edit') => agents.filter(agent => agentState(agent, needs).usable);

export function AgentMenu({ agents, needs, isNew, selected, onPick }: { agents: AgentInfo[]; needs?: 'ask' | 'edit'; isNew: boolean; selected: number; onPick: (agent: AgentInfo) => void }) {
  const usable = usableAgents(agents, needs);
  const blocked = agents.filter(agent => agent.installed && !usable.includes(agent));
  const missing = agents.filter(agent => !agent.installed).length;
  return (
    <div className="popover wide" role="menu" aria-label="Choose an agent" onMouseDown={event => event.preventDefault()}>
      {usable.length === 0 && <div className="empty-row">No agent is ready yet</div>}
      {usable.map((agent, i) => (
        <button key={agent.id} role="menuitem" className={i === selected ? 'sel' : ''} onClick={() => onPick(agent)}>
          <AgentMark agent={agent.id} name={agent.name} size="sm" />{agent.name}
          <span className="k">{agent.notYetTried && !agentState(agent, needs).signIn ? <NotYetTried /> : agentState(agent, needs).label}</span>
        </button>
      ))}
      {blocked.length > 0 && <div className="sub-head">Not available here</div>}
      {blocked.map(agent => {
        const state = agentState(agent, needs, isNew);
        return (
          <div className="why" key={agent.id}>
            <div className="row"><AgentMark agent={agent.id} name={agent.name} size="sm" />{agent.name}<span className="k">{state.label}</span></div>
            <div className="fix">{state.fix}{state.command && <> <code>{state.command}</code></>}</div>
          </div>
        );
      })}
      {missing > 0 && <div className="empty-row">{missing} more can be installed. <Link className="link" to="/agents">See agents</Link></div>}
    </div>
  );
}

/** `canClear` is false in a thread that already has a model: a follow-up can change it, not take it away. */
export function ModelMenu({ agent, model, canClear, onPick, onClose }: { agent: AgentInfo; model: string | null; canClear: boolean; onPick: (model: string | null) => void; onClose: () => void }) {
  const [search, setSearch] = useState('');
  const typed = search.trim();
  const groups = groupModels(agent.models ?? [], search);
  // An agent that cannot list its models takes the name as typed.
  const first = agent.models ? groups[0]?.models[0]?.id : typed;
  const current = agent.models?.find(item => item.current);
  // In the same place before and after the sign-in, so it can say that it worked above the models.
  const signIn = agent.readiness !== 'unchecked' && <SignIn key="sign-in" agent={agent} why={`You’re not signed in to ${agent.name}. Sign in to choose its model and use it.`} />;
  if (agentState(agent).signIn) {
    return (
      <div className="popover wide" role="dialog" aria-label={`Sign in to ${agent.name}`}>
        {signIn}
      </div>
    );
  }
  return (
    <div className="popover wide" role="dialog" aria-label={`Choose a model for ${agent.name}`}>
      {signIn}
      <input autoFocus value={search} onChange={event => setSearch(event.target.value)} aria-label={agent.models ? 'Search models' : 'Model name'} placeholder={agent.models ? 'Search models' : 'Type a model name'}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') onClose();
          if (event.key === 'Enter' && typed && first) { event.preventDefault(); onPick(first); }
        }} />
      {canClear && !typed && !current && <button className={model === null ? 'sel' : ''} aria-pressed={model === null} onClick={() => onPick(null)}>Default<span className="k">chosen by {agent.name}</span></button>}
      {!agent.models && (typed
        ? <button onClick={() => onPick(typed)}>Use <span className="mono">{typed}</span></button>
        : <div className="empty-row">{agent.name} does not list its models for acp. Type a name as {agent.name} writes it.</div>)}
      {agent.models && groups.length === 0 && <div className="empty-row">{typed ? `No model matches “${typed}”` : `${agent.name} lists no models`}</div>}
      {groups.map(group => (
        <div key={group.title} role="group" aria-label={group.title}>
          {(groups.length > 1 || group.title !== 'Other models') && <div className="sub-head">{group.title}</div>}
          {group.models.slice(0, SHOWN).map(item => (
            <button key={item.id} className={item.id === model ? 'sel' : ''} aria-pressed={item.id === model} onClick={() => onPick(item.id)} title={item.id}>
              <span className={`name ${item.name ? '' : 'mono'}`}>{item.name ?? item.id}</span>{(item.current || item.local || item.free) && <span className="k">{item.current ? `your ${agent.name} model` : item.local ? 'local' : 'free'}</span>}
            </button>
          ))}
          {group.models.length > SHOWN && <div className="empty-row">{group.models.length - SHOWN} more. Search to find them.</div>}
        </div>
      ))}
      {agent.id === 'opencode' && !agent.models?.some(item => item.local) && <div className="empty-row">Want a model on this computer? <Link className="link" to="/agents">Set up Ollama</Link></div>}
    </div>
  );
}
