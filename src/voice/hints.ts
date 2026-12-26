// The project's own words, given to the speech engine so it spells them right.
//
// They end up on the speech program's command line, which other programs on
// the computer can see, so anything that could be a secret, an address or a
// path is left out. Losing a useful word costs one typo; the list is a hint.
import { redactSecrets } from '../memory/agents-file.js';

// Speech models read only a short prompt (about 200 tokens) and drop the rest.
const MAX_CHARACTERS = 400;

// A line that talks about credentials may hold one no pattern recognises.
const ABOUT_SECRETS = /passw|secret|token|credential|private key|api[ _-]?key/i;
const ADDRESSES = /\b[a-z][a-z0-9+.-]*:\/\/\S+|\S+@\S+/gi;
const PATHS = /`[^`]*[/\\][^`]*`|\S*[/\\]\S*/g;
// Code in backticks, or a word with its joined parts (ADR-0008, Node.js).
const CANDIDATES = /`([^`]+)`|[\p{L}][\p{L}\p{N}]*(?:[-.][\p{L}\p{N}]+)*/gu;
const PLAIN_NAME = /^[\p{L}][\p{L}\p{N} .+-]{1,30}$/u;
/** Letters and digits taking turns, as keys and ids do. */
const LOOKS_RANDOM = /\p{N}\p{L}+\p{N}/u;

function isUnusual(word: string, before: string): boolean {
  // A capital or a joined-up acronym inside the word: CodeRabbit, MCP.
  if (/^.+\p{Lu}/u.test(word)) return true;
  // A name in the middle of a sentence. At the start, any word has a capital.
  return /^\p{Lu}\p{Ll}{2,}/u.test(word) && /[\p{Ll},] $/u.test(before);
}

export function hintWords(project: string, memory: string): string[] {
  const words = new Set<string>();
  let length = 0;
  const add = (raw: string) => {
    const word = raw.trim();
    if (!PLAIN_NAME.test(word) || LOOKS_RANDOM.test(word) || words.has(word)) return;
    if (length + word.length + 2 > MAX_CHARACTERS) return;
    words.add(word);
    length += word.length + 2;
  };
  add(project);
  for (const line of redactSecrets(memory).text.split('\n')) {
    const readable = line.replaceAll('[secret removed]', ' ');
    if (ABOUT_SECRETS.test(readable)) continue;
    const text = readable.replace(ADDRESSES, ' ').replace(PATHS, ' ');
    for (const match of text.matchAll(CANDIDATES)) {
      if (match[1] !== undefined || isUnusual(match[0], text.slice(0, match.index))) add(match[1] ?? match[0]);
    }
  }
  return [...words];
}
