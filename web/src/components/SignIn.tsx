// Signs an agent in from the app: a button that opens the agent's own sign-in
// in the browser, or the terminal command for a tool that needs one.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AgentInfo, type SignInProgress } from '../api';
import { Icon } from '../icons';
import { Link } from '../router';
import { useApp } from '../state';

const ASK_EVERY_MS = 1500;
// The agents whose earlier chats acp can bring in.
const HAS_CHATS = new Set(['claude', 'codex']);

/**
 * Shown while the agent needs a sign-in, and after one from here, to say it
 * worked. `again` when the agent believes it is signed in but its service refused it. `why` is said above the button, until it is done.
 */
export function SignIn({ agent, again = false, why }: { agent: AgentInfo; again?: boolean; why?: string }) {
  const { reloadAgents, agentsLoading } = useApp();
  const [progress, setProgress] = useState<SignInProgress>({ state: 'idle', message: null });
  const [done, setDone] = useState(false);
  const waiting = progress.state === 'waiting';
  const signedOut = useRef(false);
  signedOut.current = agent.readiness === 'signed-out';

  const follow = useCallback((next: SignInProgress) => {
    setProgress(next);
    if (next.state === 'signed-in') { setDone(true); void reloadAgents(true); }
  }, [reloadAgents]);

  // A sign-in opened from another page of the app carries on here.
  useEffect(() => {
    if (!agent.signInHere) return;
    let here = true;
    api.signInState(agent.id).then(now => {
      if (!here) return;
      if (now.state === 'waiting') setProgress(now);
      // It finished while nothing here was watching. That answer may be old, so the agent is asked, not believed.
      if (now.state === 'signed-in' && signedOut.current) void reloadAgents();
    }, () => {});
    return () => { here = false; };
  }, [agent.id, agent.signInHere, reloadAgents]);

  // Signed out again since: the message no longer holds.
  useEffect(() => { if (done && !agentsLoading && agent.readiness === 'signed-out') setDone(false); }, [done, agentsLoading, agent.readiness]);

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { api.signInState(agent.id).then(follow, () => {}); }, ASK_EVERY_MS);
    return () => clearInterval(timer);
  }, [waiting, agent.id, follow]);

  const act = async (ask: () => Promise<SignInProgress>) => {
    try { follow(await ask()); } catch (failure) { setProgress({ state: 'failed', message: failure instanceof Error ? failure.message : String(failure) }); }
  };
  const command = <code className="cmd">{agent.connectCommand}{again ? ' --again' : ''}</code>;

  if (done) {
    return (
      <div className="sign-in" role="status">
        <span className="sm row"><Icon name="check" />Signed in to {agent.name}. You can carry on.</span>
        {HAS_CHATS.has(agent.id) && <Link className="link sm" to="/chats">Bring in your earlier {agent.name} chats</Link>}
      </div>
    );
  }
  if (!again && agent.readiness === 'ready') return null;
  const reason = why && <span className="sm why-sign-in">{why}</span>;
  if (!agent.signInHere) {
    return (
      <div className="sign-in">
        {reason}
        <span className="sm">{agent.name} signs in from a terminal. Run this, then check again:</span>
        {command}
        <button onClick={() => void reloadAgents(true)} disabled={agentsLoading}>{agentsLoading ? 'Checking…' : 'Check again'}</button>
      </div>
    );
  }
  return (
    <div className="sign-in" role="status">
      {reason}
      {waiting
        ? <><span className="sm row"><span className="dot" />Finish the sign-in in your browser. acp never sees your password.</span><button onClick={() => void act(() => api.cancelSignIn(agent.id))}>Cancel</button></>
        : <button className="primary" onClick={() => void act(() => api.signIn(agent.id))}>{progress.state === 'failed' ? 'Try again' : `Sign in to ${agent.name}`}</button>}
      {progress.state === 'failed' && <span className="sm">{progress.message}</span>}
      <details className="more"><summary>Use a terminal instead</summary>{command}</details>
    </div>
  );
}
