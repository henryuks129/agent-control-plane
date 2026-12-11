// Reads a key without showing it. At a terminal the typed characters are not
// echoed; from a pipe (`printf '%s\n' "$KEY" | acp keys add xai`) one line
// is read per question.

// What a pipe sent after the line already read, kept for the next question
// (Cloudflare asks for an account ID after the key), and whether it ended.
let leftover = '';
let ended = false;
// A line that ended in "\r" may have its "\n" in the next piece of input;
// that "\n" belongs to the line already read, not to an empty answer.
let afterCR = false;

export function readSecret(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
  return new Promise((resolve, reject) => {
    // The prompt goes to the error stream, so piping the command's output
    // somewhere keeps only its result.
    output.write(prompt);
    const tty = Boolean(input.isTTY);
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
    const onEnd = () => { ended = true; finish(value.trim()); };
    const onData = (chunk: Buffer | string) => {
      const text = String(chunk);
      let index = 0;
      for (const char of text) {
        index += char.length;
        const skip = afterCR && char === '\n';
        afterCR = false;
        if (skip) continue;
        if (char === '\n' || char === '\r') {
          afterCR = char === '\r';
          if (!tty) leftover = text.slice(index);
          return finish(value);
        }
        if (char === '\u0003') return finish('', new Error('Cancelled.')); // Ctrl-C in raw mode
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    if (!tty && leftover) {
      const earlier = leftover;
      leftover = '';
      onData(earlier);
      if (settled) return;
    }
    if (!tty && ended) return finish(value.trim());
    if (tty) input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
  });
}
