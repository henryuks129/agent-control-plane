// A finished plan, above the message box. The plan itself is the agent's last
// message in the thread, and what to change goes in the message box below.
import { useState } from 'react';
import { api, type ThreadDetail, type ThreadSummary } from '../api';
import { Icon } from '../icons';

export function PlanCard({ thread, onGoing }: { thread: ThreadDetail; onGoing: (next: ThreadSummary) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      onGoing(await api.goAhead(thread.id, thread.turns));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="queue plan" aria-label="Plan ready">
      <div className="queue-head"><Icon name="plan" /><strong>Plan ready</strong><span className="grow">Go ahead, or say below what to change.</span>
        <button className="primary" onClick={() => void go()} disabled={busy}>Go ahead</button></div>
      {error && <p className="queue-note" style={{ color: 'var(--danger)' }}>{error}</p>}
    </section>
  );
}
