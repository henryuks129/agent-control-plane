// The microphone in the message box and what it shows while in use. The
// rules live in ./recorder.ts; this file only draws its state.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { api, currentProject } from '../api';
import { Icon } from '../icons';
import { insertAt } from './audio';
import { openMic, recordingProblem } from './mic';
import { createRecorder, isBusy, type Notice } from './recorder';
import { setSilenceSeconds, SILENCE_CHOICES, silenceSeconds } from './settings';

const LOOKS_PER_SECOND = 10;
const BARS = 16;
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** The last moments of loudness as bars. Screen readers get the words beside it. */
function Meter({ level, seconds }: { level: number; seconds: number }) {
  const recent = useRef<number[]>(Array(BARS).fill(0));
  const seen = useRef(-1);
  if (seen.current !== seconds) { seen.current = seconds; recent.current = [...recent.current.slice(1), level]; }
  return <span className="wave" aria-hidden="true">{recent.current.map((value, i) => <i key={i} style={{ height: 3 + Math.round(value * 15) }} />)}</span>;
}

function NoticePanel({ notice, onRetry, off, onClose }: { notice: Notice; onRetry: () => void; off: boolean; onClose: () => void }) {
  return (
    <div className={`voice-note ${notice.tone}`} role={notice.tone === 'bad' ? 'alert' : 'status'}>
      <Icon name="alert" />
      <div className="grow">
        {notice.text}
        {notice.setup && <ol>{notice.setup.map(step => <li key={step.text}>{step.text}{step.command && <> <code className="cmd">{step.command}</code></>}</li>)}</ol>}
      </div>
      {notice.retry && <button onClick={onRetry} disabled={off}>Try again</button>}
      <button className="quiet icon-btn" onClick={onClose} aria-label="Close this message"><Icon name="close" /></button>
    </div>
  );
}

/**
 * Voice for one message box: a button for its bar and a panel to show above
 * its text. Sending and talking take turns, so words are never lost between
 * them: `sending` holds voice back, and `busy` tells the box to hold Send.
 */
export function useVoice(area: RefObject<HTMLTextAreaElement | null>, setText: (text: string) => void, sending: boolean): { button: ReactNode; panel: ReactNode; busy: boolean } {
  const latest = useRef(setText);
  latest.current = setText;
  const [recorder] = useState(() => createRecorder({
    unsupported: recordingProblem,
    status: api.voice,
    openMic,
    transcribe: async (wav, signal) => (await api.transcribe(wav, signal)).text,
    insert: spoken => {
      const box = area.current;
      if (!box) return;
      // After a selection, not over it: nothing typed is ever replaced.
      const next = insertAt(box.value, box.selectionEnd, spoken);
      latest.current(next.text);
      requestAnimationFrame(() => { box.focus(); box.setSelectionRange(next.cursor, next.cursor); });
    },
    silenceSeconds,
    now: () => performance.now(),
  }));
  const state = useSyncExternalStore(recorder.subscribe, recorder.state);
  const { phase } = state;

  // Leaving the page, or choosing another project in it, turns the microphone
  // off and forgets the recording: it was meant for the project it began in.
  const project = currentProject();
  useEffect(() => () => recorder.cancel(), [recorder, project]);
  useEffect(() => {
    if (phase !== 'listening') return;
    const timer = setInterval(recorder.tick, 1000 / LOOKS_PER_SECOND);
    return () => clearInterval(timer);
  }, [phase, recorder]);
  useEffect(() => {
    if (phase === 'idle') return;
    // Caught before the message box or a menu sees it, wherever the focus is.
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); recorder.cancel(); } };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [phase, recorder]);

  const listening = phase === 'listening';
  const button = (
    <button type="button" className={`quiet icon-btn ${listening ? 'on' : ''}`} aria-pressed={listening} disabled={sending || (phase !== 'idle' && !listening)}
      aria-label={listening ? 'Stop and turn into text' : 'Talk instead of typing'} title={listening ? 'Stop and turn into text' : 'Talk instead of typing'} onClick={() => void recorder.toggle()}>
      <Icon name="mic" />
    </button>
  );
  const panel = state.phase === 'idle' ? state.notice && <NoticePanel notice={state.notice} onRetry={() => void recorder.retry()} off={sending} onClose={recorder.cancel} /> : (
    <div className="voice-live">
      {state.phase === 'listening' && <span className="rec" aria-hidden="true" />}
      <span role="status">
        {state.phase === 'starting' ? 'Opening the microphone…' : state.phase === 'listening' ? 'Listening'
          : state.phase === 'writing' ? 'Turning speech into text…' : <>{state.problem && <>{state.problem} </>}Were you still talking? Continue?</>}
      </span>
      {state.phase === 'listening' && <><Meter level={state.level} seconds={state.seconds} /><span className="mono" role="timer" aria-label="Recording time">{clock(state.seconds)}</span></>}
      <span className="acts">
        {state.phase === 'asking' && <><button className="primary" onClick={() => void recorder.resume()}>Continue</button>{state.heard && <button onClick={() => void recorder.stop()}>Use what I said</button>}</>}
        <button className="quiet" onClick={recorder.cancel}>Cancel</button>
      </span>
    </div>
  );
  return { button, panel, busy: isBusy(state) };
}

/** The Settings row for how long a silence ends listening. */
export function SilenceSetting() {
  const [chosen, setChosen] = useState(silenceSeconds);
  return (
    <div className="item">
      <span className="grow">Stop listening after silence<span className="sub">acp then asks if you were still talking.</span></span>
      <div className="seg" style={{ margin: 0 }}>{SILENCE_CHOICES.map(([seconds, label]) => <button key={seconds} className={chosen === seconds ? 'on' : ''} aria-pressed={chosen === seconds} style={{ padding: '0 10px', whiteSpace: 'nowrap' }} onClick={() => { setSilenceSeconds(seconds); setChosen(seconds); }}>{label}</button>)}</div>
    </div>
  );
}
