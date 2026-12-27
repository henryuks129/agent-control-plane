// The project's own words, given to the speech engine so it spells them right.
//
// Anything that could be a secret, an address or a path is left out: a prompt
// is no place for it, even one that stays on this computer. Losing a useful
// word costs one typo; the list is a hint.
import { redactSecrets } from '../memory/agents-file.js';

// Speech models read only a short prompt (about 200 tokens) and drop the rest.
const MAX_CHARACTERS = 400;

// A line that talks about credentials may hold one no pattern recognises.
const ABOUT_SECRETS = /passw|pass[ -]?(?:phrase|code)|\bpwd\b|secret|token|credential|private key|api[ _-]?key|authorization|authentication|cookie|\bbearer\b/i;
// "Basic" and "Digest" are plain words too, so only with a coded word after them.
// The counts are limited so that a very long line is not read again and again.
const SIGN_IN_SCHEME = /\b(?:[Bb]asic|BASIC|[Dd]igest|DIGEST)[\s:=]{1,5}\S{0,200}\p{Lu}/u;
// "Password:" alone on its line, perhaps in bold: the value comes below it.
const LABEL_ONLY = /[:=][\s*_]*$/;
const BLANK_OR_FENCE = /^\s*(?:```.*)?$/;
/** An address or a path: both hold a slash or an @. */
const PLACE = /[/\\@]/;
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

/** The line without addresses and paths. Memory has no size limit, so each step reads the line once. */
const withoutPlaces = (line: string) => line
  .replace(/`[^`]*`/g, code => (PLACE.test(code) ? ' ' : code))
  .replace(/\S+/g, word => (PLACE.test(word) ? ' ' : word));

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
  let valueBelow = false;
  for (const line of redactSecrets(memory).text.split('\n')) {
    const readable = line.replaceAll('[secret removed]', ' ');
    if (ABOUT_SECRETS.test(readable) || SIGN_IN_SCHEME.test(readable)) { valueBelow = LABEL_ONLY.test(readable); continue; }
    if (valueBelow) { valueBelow = BLANK_OR_FENCE.test(readable); continue; }
    const text = withoutPlaces(readable);
    for (const match of text.matchAll(CANDIDATES)) {
      if (match[1] !== undefined || isUnusual(match[0], text.slice(Math.max(0, match.index - 2), match.index))) add(match[1] ?? match[0]);
    }
  }
  return [...words];
}
