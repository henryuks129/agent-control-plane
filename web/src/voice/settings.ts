// How long acp waits in silence before it stops listening. Kept in this browser.
const KEY = 'acp-voice-silence';
export const SILENCE_CHOICES: Array<[number, string]> = [[30, '30 s'], [60, '1 min'], [120, '2 min']];
const DEFAULT = 60;

export function silenceSeconds(): number {
  const saved = Number(localStorage.getItem(KEY));
  return SILENCE_CHOICES.some(([seconds]) => seconds === saved) ? saved : DEFAULT;
}
export const setSilenceSeconds = (seconds: number) => localStorage.setItem(KEY, String(seconds));
