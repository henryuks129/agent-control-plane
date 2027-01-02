// The project's own words, given to the speech engine so it spells them right.
//
// No password may reach another program, not even one on this computer. What
// a password looks like cannot be known, so words are taken only from where
// one is not expected: plain sentences, in sections that say nothing about
// credentials. Losing a useful word costs one typo; the list is a hint.
import { redactSecrets } from '../memory/agents-file.js';

// Speech models read only a short prompt (about 200 tokens) and drop the rest.
const MAX_CHARACTERS = 400;

// Also inside a longer name, such as DB_PWD or dbPwd.
const ABOUT_SECRETS = /passw|pass[ _-]?(?:phrase|code)|pwd|secret|token|credential|private[ _-]?key|api[ _-]?key|authorization|authentication|cookie|\bbearer\b/i;
// "Basic" and "Digest" are plain words too, so only with a coded word after them.
// The counts are limited so that a very long line is not read again and again.
const SIGN_IN_SCHEME = /\b(?:[Bb]asic|BASIC|[Dd]igest|DIGEST)[\s:=]{1,5}\S{0,200}\p{Lu}/u;
const REMOVED = '[secret removed]';
const HEADING = /^ {0,3}(#{1,6})(?:\s|$)/;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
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

/**
 * The lines outside code, in sections that do not mention credentials. One
 * mention drops its whole section and the deeper ones below it: the value can
 * be above the word that names it, or many lines under it.
 */
function safeLines(memory: string): string[] {
  const safe: string[][] = [];
  let section: string[] = [];
  let level = 0;
  // The marks that opened a code block; only as many of the same, alone, close it.
  let fenced = '';
  let mentioned = false;
  // The heading level whose section was dropped; deeper ones go with it.
  let droppedAt = Infinity;
  const close = () => {
    if (mentioned) droppedAt = Math.min(droppedAt, level);
    else if (droppedAt === Infinity) safe.push(section);
    section = [];
    mentioned = false;
  };
  for (const line of memory.split('\n')) {
    const fence = FENCE.exec(line);
    const heading = fenced || fence ? null : HEADING.exec(line);
    if (heading) {
      close();
      level = heading[1].length;
      if (level <= droppedAt) droppedAt = Infinity;
    }
    mentioned ||= line.includes(REMOVED) || ABOUT_SECRETS.test(line) || SIGN_IN_SCHEME.test(line);
    if (fence && !fenced) fenced = fence[1];
    else if (fence && fence[1].startsWith(fenced) && !fence[2].trim()) fenced = '';
    else if (!fenced) section.push(line);
  }
  close();
  return safe.flat();
}

/** The parts of a line that read as a sentence. What follows a colon, an equals sign or a table's bar is often only a value. */
const sentences = (line: string) => line.split(/[:=|]/).filter(part => part.split(/\s+/).filter(word => /^\p{Ll}+[,.;!?]?$/u.test(word)).length >= 2);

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
  for (const line of safeLines(redactSecrets(memory).text)) {
    for (const text of sentences(withoutPlaces(line))) {
      for (const match of text.matchAll(CANDIDATES)) {
        if (match[1] !== undefined || isUnusual(match[0], text.slice(Math.max(0, match.index - 2), match.index))) add(match[1] ?? match[0]);
      }
    }
  }
  return [...words];
}
