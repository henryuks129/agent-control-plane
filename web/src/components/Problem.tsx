// What went wrong in a turn: what it means, what to do, and the agent's own
// words under Details for whoever wants them.
import type { Problem as Found } from '../../../src/app/failures';
import type { AgentInfo } from '../api';
import { Icon } from '../icons';
import { SignIn } from './SignIn';

/** Readable when it is JSON; as it was printed when it is not. */
function tidy(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

/** Only the last turn offers the sign-in: an earlier one has been dealt with. */
export function Problem({ problem, agent, last }: { problem: Found; agent: AgentInfo | undefined; last: boolean }) {
  return (
    <div className="event warn problem">
      <Icon name="alert" />
      <div className="grow">
        <strong>{problem.title}</strong>
        <p>{problem.help}</p>
        {last && problem.action === 'sign-in' && agent && <SignIn agent={agent} again={agent.signedIn === true} />}
        <details className="more"><summary>Details</summary>{problem.details.map(text => <pre className="raw" key={text}>{tidy(text)}</pre>)}</details>
      </div>
    </div>
  );
}
