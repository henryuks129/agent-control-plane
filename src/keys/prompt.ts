// Reads a key without showing it. At a terminal the typed characters are not
// echoed; from a pipe (`printf '%s\n' "$KEY" | acp keys add xai`) one line
// is read per question.

// Kept per stream: what a pipe sent after the line already read, for the
// next question (Cloudflare asks for an account ID after the key); whether
// it ended; and whether the last line ended in "\r", whose "\n" may come in
// the next piece of input and belongs to that line, not to an empty answer.
interface StreamState { leftover: string; ended: boolean; afterCR: boolean }
const states = new WeakMap<object, StreamState>();
const stateOf = (input: object): StreamState => {
  let state = states.get(input);
  if (!state) states.set(input, state = { leftover: '', ended: false, afterCR: false });
  return state;
};

export function readSecret(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
  return new Promise((resolve, reject) => {
    // The prompt goes to the error stream, so piping the command's output
    // somewhere keeps only its result.
    output.write(prompt);
    const tty = Boolean(input.isTTY);
    const state = stateOf(input);
    let value = '';
    let settled = false;
    const finish = (result: string, error?: Error) => {
      if (settled) return;
      settled = true;
      input.off('data', onData);
      input.off('end', onEnd);
      if (tty) { input.setRawMode(false); output.write('\n'); }
      input.pause();
      if (error) reject(error); else resolve(result);
    };
    const onEnd = () => { state.ended = true; finish(value.trim()); };
    const onData = (chunk: Buffer | string) => {
      const text = String(chunk);
      let index = 0;
      for (const char of text) {
        index += char.length;
        const skip = state.afterCR && char === '\n';
        state.afterCR = false;
        if (skip) continue;
        if (char === '\n' || char === '\r') {
          state.afterCR = char === '\r';
          if (!tty) state.leftover = text.slice(index);
          return finish(value);
        }
        if (char === '\u0003') return finish('', new Error('Cancelled.')); // Ctrl-C in raw mode
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    if (!tty && state.leftover) {
      const earlier = state.leftover;
      state.leftover = '';
      onData(earlier);
      if (settled) return;
    }
    if (!tty && state.ended) return finish(value.trim());
    if (tty) input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
  });
}
