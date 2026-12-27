import { useState } from 'react';
import { ACTION_LABEL, type Action } from '../hints';

/**
 * The button that does a step the app would otherwise ask someone to type.
 * It shows its own progress and any refusal next to it.
 */
export function StepButton({ action, work, primary = false, small = false }: { action: Action; work: () => Promise<unknown>; primary?: boolean; small?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const press = async () => {
    setBusy(true); setError(null);
    try { await work(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(false); }
  };
  return (
    <span className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
      <button className={primary ? 'primary' : 'quiet'} style={small ? { fontSize: 12 } : undefined} onClick={() => void press()} disabled={busy}>{busy ? 'Working…' : ACTION_LABEL[action]}</button>
      {error && <span className="xs" style={{ color: 'var(--bad)' }}>{error}</span>}
    </span>
  );
}
