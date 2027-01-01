// The messages waiting for the agent to finish, above the message box: what
// will start, in what order, and why nothing starts while the queue is paused.
import { explainFailure } from '../../../src/app/failures';
import { useState } from 'react';
import { savedDraft, type Draft } from '../../../src/app/queue-view';
import { api, type QueuedMessage, type ThreadDetail, type ThreadQueue } from '../api';
import { Icon } from '../icons';
import { AgentMark, ContextChips } from './ui';

const PAUSED = {
  failed: 'Paused: the last turn needs you.',
  stopped: 'Paused because you stopped the agent.',
  restarted: 'Paused: this was queued before acp or this computer last started.',
  'not-started': 'Paused: the next message could not start.',
};

export function Queue({ thread, onQueue }: { thread: ThreadDetail; onQueue: (queue: ThreadQueue) => void }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const { messages, paused } = thread.queue;
  // The message being edited can start, or be removed on another page, before the edit is saved.
  const lost = draft && !messages.some(message => message.id === draft.id) ? draft : null;
  if (messages.length === 0 && !lost) return null;

  const act = async (work: () => Promise<ThreadQueue>): Promise<ThreadQueue | null> => {
    setBusy(true);
    setError(null);
    try {
      const next = await work();
      onQueue(next);
      return next;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!draft || busy || !draft.text.trim()) return;
    const saved = await act(() => api.editQueued(thread.id, draft.id, { text: draft.text, revision: draft.revision }));
    if (saved) setDraft(current => savedDraft(current, draft, saved));
  };
  const copy = async (id: string, text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(id); } catch { setError('Your browser did not allow copying. Select the text instead.'); }
  };

  const state = thread.decided ? 'Not sent: this thread is closed. Copy what you still need.'
    : paused ? PAUSED[paused.why]
    : thread.status === 'working' ? 'The next one starts when the agent finishes.'
    : 'The next one starts when another thread finishes.';

  const row = (message: QueuedMessage, index: number) => {
    const editing = draft?.id === message.id;
    return (
      <li key={message.id} className="queued">
        <span className="num muted" aria-hidden="true">{index + 1}</span>
        <div className="grow">
          {editing ? (
            <>
              <textarea aria-label={`Edit queued message ${index + 1}`} rows={3} autoFocus onFocus={event => event.target.setSelectionRange(event.target.value.length, event.target.value.length)} value={draft.text} onChange={event => setDraft({ ...draft, text: event.target.value })}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Escape') setDraft(null);
                  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void save(); }
                }} />
              <div className="row">
                {draft.revision !== message.revision && <span className="xs" style={{ color: 'var(--warning)' }}>Changed on another page to: {message.text}</span>}
                <button className="quiet spacer" onClick={() => setDraft(null)}>Cancel</button>
                {draft.revision !== message.revision
                  ? <button onClick={() => setDraft({ ...draft, revision: message.revision })}>Keep mine</button>
                  : <button className="primary" onClick={() => void save()} disabled={busy || !draft.text.trim()}>Save</button>}
              </div>
            </>
          ) : <p title={message.text}>{message.text}</p>}
          {message.context && <ContextChips context={message.context} />}
        </div>
        {!editing && message.agent !== thread.agent && <AgentMark agent={message.agent} name={message.agentName} size="sm" />}
        {!editing && (
          <div className="queued-actions">
            {thread.decided ? (
              <button className="quiet icon-btn" onClick={() => void copy(message.id, message.text)} aria-label={`Copy message ${index + 1}`} title="Copy"><Icon name={copied === message.id ? 'check' : 'copy'} /></button>
            ) : <>
              <button className="quiet icon-btn" onClick={() => void act(() => api.moveQueued(thread.id, message.id, 'up'))} disabled={busy || index === 0} aria-label={`Move message ${index + 1} up`} title="Move up"><Icon name="down" className="flip" /></button>
              <button className="quiet icon-btn" onClick={() => void act(() => api.moveQueued(thread.id, message.id, 'down'))} disabled={busy || index === messages.length - 1} aria-label={`Move message ${index + 1} down`} title="Move down"><Icon name="down" /></button>
              <button className="quiet icon-btn" onClick={() => { setError(null); setDraft({ id: message.id, revision: message.revision, text: message.text }); }} aria-label={`Edit message ${index + 1}`} title="Edit"><Icon name="edit" /></button>
            </>}
            <button className="quiet icon-btn" onClick={() => void act(() => api.removeQueued(thread.id, message.id))} disabled={busy} aria-label={`Remove message ${index + 1}`} title="Remove"><Icon name="close" /></button>
          </div>
        )}
      </li>
    );
  };

  return (
    <section className="queue" aria-label="Queued messages">
      {messages.length > 0 && (
        <div className={`queue-head ${paused && !thread.decided ? 'warn' : ''}`} role="status">
          <strong>Queued {messages.length}</strong>
          <span className="grow">{state}{paused?.detail && !thread.decided && <small>{explainFailure([paused.detail], thread.agentName)?.title ?? paused.detail}</small>}</span>
          {paused && !thread.decided && <button onClick={() => void act(() => api.resumeQueue(thread.id))} disabled={busy}>Resume</button>}
        </div>
      )}
      {error && <p className="xs queue-note" role="alert" style={{ color: 'var(--danger)' }}>{error}</p>}
      {lost && (
        <div className="queue-note">
          <p className="xs" role="status" style={{ color: 'var(--warning)' }}>This message was started or removed before you saved. Your edit was not sent:</p>
          <p>{lost.text}</p>
          <div className="row"><button className="quiet spacer" onClick={() => setDraft(null)}>Discard</button><button onClick={() => void copy(lost.id, lost.text)}>{copied === lost.id ? 'Copied' : 'Copy'}</button></div>
        </div>
      )}
      {messages.length > 0 && <ol>{messages.map(row)}</ol>}
    </section>
  );
}
