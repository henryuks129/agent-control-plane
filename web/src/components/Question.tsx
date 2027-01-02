// What the agent asked, above the message box: its choices, a box for the
// person's own words, and Send, which starts the agent's next turn.
import { useState } from 'react';
import { api, type ThreadDetail, type ThreadSummary } from '../api';
import { Icon } from '../icons';

export function QuestionCard({ thread, onAnswered, onStop }: { thread: ThreadDetail; onAnswered: (next: ThreadSummary) => void; onStop: () => void }) {
  const asked = thread.question!;
  // Kept apart, so typing a word that is also a choice does not pick it, and unpicking a choice brings the words back.
  const [given, setGiven] = useState<Array<{ picked: string | null; words: string }>>(() => asked.questions.map(() => ({ picked: null, words: '' })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answers = given.map(({ picked, words }) => picked ?? words);
  const ready = answers.every(answer => answer.trim());
  const pick = (index: number, choice: string) => setGiven(current => current.map((item, i) => (i === index ? { ...item, picked: item.picked === choice ? null : choice } : item)));
  const write = (index: number, words: string) => setGiven(current => current.map((item, i) => (i === index ? { picked: null, words } : item)));

  const send = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      onAnswered(await api.answer(thread.id, { question: asked.id, answers }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="queue question-card" aria-label="Needs your answer">
      <div className="queue-head warn"><Icon name="alert" /><strong>Needs your answer</strong><span className="grow">{thread.agentName} waits until you reply.</span></div>
      <div className="ask-body">
        {asked.questions.map((item, index) => (
          <div key={index} role="group" aria-labelledby={`${asked.id}-${index}`}>
            <p id={`${asked.id}-${index}`}>{item.question}</p>
            {item.choices.length > 0 && (
              <div className="ask-choices">
                {item.choices.map(choice => <button key={choice} className={given[index].picked === choice ? 'on' : ''} aria-pressed={given[index].picked === choice} disabled={busy} onClick={() => pick(index, choice)}>{choice}</button>)}
              </div>
            )}
            <textarea aria-label={`Your answer to: ${item.question}`} rows={1} disabled={busy} placeholder={item.choices.length ? 'Or answer in your own words' : 'Your answer'}
              value={given[index].picked === null ? given[index].words : ''} onChange={event => write(index, event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
          </div>
        ))}
      </div>
      {error && <p className="queue-note" role="alert" style={{ color: 'var(--danger)' }}>{error}</p>}
      <div className="queue-head"><button className="quiet" disabled={busy} onClick={onStop}>Stop instead</button><button className="primary spacer" disabled={!ready || busy} onClick={() => void send()}>{busy ? 'Sending…' : 'Send answer'}</button></div>
    </section>
  );
}
