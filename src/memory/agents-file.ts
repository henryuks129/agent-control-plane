// Writes a short summary of project memory into the files agents already
// read: AGENTS.md (Codex, OpenCode and others) and CLAUDE.md (Claude Code).
// See ADR-0008 §9g.
//
// Why: an agent started outside ACP, with no ACP server, still gets the
// project's memory. `.acp/` stays the source; these files are a generated
// copy of a summary.
//
// The promise this file keeps: ACP changes only its own marked block. Every
// other byte of AGENTS.md and CLAUDE.md belongs to the user.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { replaceFile } from '../skills/files.js';
import { isLink, loadProjectMemory, readMemoryFile, type ProjectMemory } from './store.js';

// 'refused': there was something to write, but the file is a link, could not
// be read, or is not UTF-8, so it was left as it was.
export type BlockStatus = 'created' | 'updated' | 'unchanged' | 'conflict' | 'refused';

export interface SyncReport {
  agents: BlockStatus;
  claude: 'created' | 'updated' | 'unchanged' | 'refused';
  /** True when the knowledge was too long for the summary and was cut. */
  truncated: boolean;
  /** Reasons nothing (or not everything) was written. Empty means all good. */
  problems: string[];
}

/**
 * Agents load these files into every session, so each byte costs context on
 * every task. Codex stops reading project instructions at 32 KiB by default;
 * 8 KB leaves most of that for the user's own text.
 */
export const ROOT_BLOCK_BUDGET_BYTES = 8192;

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

/** Builds the text that goes inside the block: knowledge plus an index of rules. */
export function buildSummary(memory: ProjectMemory, budgetBytes = ROOT_BLOCK_BUDGET_BYTES): { text: string; truncated: boolean } {
  const head = '## Project memory (managed by ACP)';

  // Rule bodies are left out. Listing every rule in full would load all of
  // them into every session; an index lets the agent open only the ones that
  // apply to the files it is changing.
  const ruleLines = memory.rules.map(rule => {
    const where = rule.paths.length ? `applies to \`${rule.paths.join('`, `')}\`` : 'applies when relevant';
    return `- \`${rule.name}\` ${where} (.acp/rules/${rule.name}.md)`;
  });
  const rulesPart = ruleLines.length
    ? ['### Rules for specific paths', 'Before changing a file, read the rules that apply to it. If two disagree, the narrower path wins.', ...ruleLines].join('\n')
    : '';

  const cutNote = 'Knowledge was cut to fit. Full text: .acp/knowledge.md';
  const join = (parts: string[]) => parts.filter(Boolean).join('\n\n');

  const full = join([head, memory.knowledge.trim(), rulesPart]);
  if (bytes(full) <= budgetBytes) return { text: full, truncated: false };

  // Over budget: keep whole paragraphs from the top until the next would not
  // fit. A paragraph cut in the middle can change its meaning.
  const paragraphs = memory.knowledge.trim().split(/\n{2,}/).map(paragraph => paragraph.trimEnd());
  const kept: string[] = [];
  for (const paragraph of paragraphs) {
    if (bytes(join([head, ...kept, paragraph, cutNote, rulesPart])) > budgetBytes) break;
    kept.push(paragraph);
  }
  return { text: join([head, ...kept, cutNote, rulesPart]), truncated: true };
}

// The block records a hash of what ACP wrote. If the text inside no longer
// matches the hash, a person edited it, and ACP must not overwrite that edit.
// A file saved with Windows line endings has \r\n throughout, the block
// included, so both are read as one block and the file keeps its own kind.
const BLOCK = /<!-- acp:begin sha256=([0-9a-f]{12})[^>]*-->\r?\n([\s\S]*?)\r?\n<!-- acp:end -->/;

const lineEnding = (text: string) => text.includes('\r\n') ? '\r\n' : '\n';
const withEnding = (text: string, eol: string) => eol === '\n' ? text : text.replace(/\r?\n/g, eol);
const gapBefore = (existing: string, eol: string) => existing === '' ? '' : existing.endsWith('\n') ? eol : eol + eol;

function hashOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

function renderBlock(summary: string, eol = '\n'): string {
  return withEnding([
    `<!-- acp:begin sha256=${hashOf(summary)} generated from .acp/ by ACP; edit the files in .acp/ instead of this block -->`,
    summary,
    '<!-- acp:end -->',
  ].join('\n'), eol);
}

/** Returns the new contents of AGENTS.md, without writing anything. */
export function syncBlock(existing: string | null, given: string): { text: string; status: BlockStatus } {
  // Knowledge saved with \r\n gives a summary with \r\n. The block is made,
  // hashed and compared with plain \n, so the same memory always gives the
  // same block whatever the line endings of the file it came from.
  const summary = given.replace(/\r\n/g, '\n');
  if (existing === null) return { text: `${renderBlock(summary)}\n`, status: 'created' };
  const eol = lineEnding(existing);
  const block = renderBlock(summary, eol);

  const found = BLOCK.exec(existing);
  if (!found) return { text: `${existing}${gapBefore(existing, eol)}${block}${eol}`, status: 'updated' };

  const [whole, recordedHash, written] = found;
  // The hash is of the text with plain \n, as ACP makes it now. A block an
  // older sync wrote from \r\n knowledge was hashed as written; it is still
  // ACP's own, and is rewritten in the current form.
  const inner = written.replace(/\r\n/g, '\n');
  const current = hashOf(inner) === recordedHash;
  if (!current && hashOf(written) !== recordedHash) return { text: existing, status: 'conflict' };
  if (current && inner === summary) return { text: existing, status: 'unchanged' };

  // A replacer function, so "$" in the summary is not read as a pattern.
  return { text: existing.replace(whole, () => block), status: 'updated' };
}

/**
 * Claude Code reads CLAUDE.md, not AGENTS.md. One import line makes it read
 * both, which avoids keeping two copies of the summary in step.
 */
export function ensureClaudeImport(existing: string | null): { text: string; changed: boolean } {
  if (existing === null) return { text: '@AGENTS.md\n', changed: true };
  if (/AGENTS\.md/.test(existing)) return { text: existing, changed: false };
  const eol = lineEnding(existing);
  return { text: `${existing}${gapBefore(existing, eol)}@AGENTS.md${eol}`, changed: true };
}

// Memory is committed to Git and copied into every agent's context, so a
// secret in it would spread widely (AGENTS.md rule 11). These patterns catch
// the common shapes; they are a safety net, not proof that text is clean.
// The same list guards memory, checkpoints, imported skills and chats.
const SPECIFIC_SECRETS: Array<[string, RegExp]> = [
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['NVIDIA key', /\bnvapi-[A-Za-z0-9_-]{20,}/],
  ['API key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['AWS key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/],
  ['Stripe key', /\b[sr]k_live_[0-9A-Za-z]{20,}/],
];

// A name that holds a secret: the word itself, or a longer name ending in it
// (OPENAI_API_KEY, AWS_SECRET_ACCESS_KEY, openaiApiKey, "password"). The name
// must end there, so `tokenizer`, `max_tokens` and `passwordHash` are code.
const SECRET_WORD = String.raw`(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|token|password|passwd)`;
// A name may follow `$`, as in PHP, PowerShell and Perl (`$password = ...`).
const ASSIGNED_NAME = String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,64}?${SECRET_WORD}(?![A-Za-z0-9])\\?["']?\s*(?::=|=>|[:=])\s*`;
// A bare value: a long run of the characters keys are made of, as the check
// has always matched, with any dotted parts after it (a.b.c tokens), so it
// is removed whole.
const BARE_VALUE = String.raw`[A-Za-z0-9_\-/+][A-Za-z0-9_\-/+=]{15,}(?:\.[A-Za-z0-9_\-/+=]+)*(?![A-Za-z0-9_\-/+=])`;
// A quoted value runs to its own closing quote, spaces and the other quote
// included, so a password is judged, and removed, whole.
// Backticks count as quotes, and a quote with a backslash before it does not
// end the value.
const QUOTED_VALUE = String.raw`(?<quote>["'${'`'}])(?<quoted>(?:\\.|(?!\k<quote>)[^\r\n\\]){8,}?)\k<quote>`;
// A quote with no end (a log or chat line cut off) is read as a bare value.
const ASSIGNED = new RegExp(String.raw`(?<name>${ASSIGNED_NAME})(?:${QUOTED_VALUE}|(?<open>\\?["'${'`'}]?)(?<bare>${BARE_VALUE}))`, 'gi');

// Only recognisable placeholder forms are let through, never a value that
// merely contains such a word: a real key can hold "sample" or "your".
// - a whole reference to a value kept elsewhere: $VAR, ${VAR}, {{ x }}, %(x)s, %{x}, #{x}, <your key>, ...
// - one character repeated (xxxx, ****)
// - wording made only of placeholder words, one of them a marker
//   (your-api-key-here, REPLACE_WITH_YOUR_SECRET, changeme)
// The whole value must have one of these forms; one that only starts like
// them ("$ecretPassw0rd!", "{{abc...") is judged like any other value. $ and
// a name is a variable, as in a shell or PHP, so "$dbPassw0rd" passes.
const REFERENCE = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^{}]+\}|\{\{[^{}]*\}\}|%\([A-Za-z0-9_]+\)[sdr]|%\{[^{}]+\}|#\{[^{}]+\}|<[^<>]+>|\.{3,}|…)$/;
const PLACEHOLDER_WORDS = new Set(['your', 'my', 'the', 'a', 'an', 'api', 'key', 'secret', 'token', 'password', 'passwd', 'pass', 'pwd', 'access', 'auth', 'client', 'private', 'bot', 'app', 'id', 'here', 'goes', 'put', 'insert', 'enter', 'replace', 'with', 'me', 'change', 'changeme', 'example', 'sample', 'placeholder', 'dummy', 'redacted', 'value', 'todo', 'xxx', 'fake', 'test', 'own', 'real', 'actual']);
const PLACEHOLDER_MARKERS = new Set(['your', 'my', 'here', 'insert', 'enter', 'replace', 'change', 'changeme', 'example', 'sample', 'placeholder', 'dummy', 'redacted', 'todo', 'xxx', 'fake', 'test']);

function isPlaceholder(value: string): boolean {
  if (REFERENCE.test(value) || /^(.)\1+$/.test(value)) return true;
  const words = value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_.-]+/).filter(Boolean);
  return words.length > 0 && words.every(word => PLACEHOLDER_WORDS.has(word)) && words.some(word => PLACEHOLDER_MARKERS.has(word));
}

function looksSecret(value: string, quoted: boolean): boolean {
  if (isPlaceholder(value)) return false;
  if (!quoted) return true;
  const words = value.trim().split(/\s+/);
  const keyLike = (text: string) => (/[A-Za-z]/.test(text) && /\d/.test(text)) || /[^A-Za-z0-9_\s-]/.test(text);
  // Quoted text with spaces: a sentence ("Password must be at least 8
  // characters") is a label; a few words with digits or symbols, or one long
  // run, is a password.
  if (words.length > 1) return words.some(word => word.length >= 16) || (words.length <= 3 && keyLike(value));
  // One quoted word: a label such as "Password" or "access-token", unless it
  // is long or mixes letters with digits or symbols.
  return value.length >= 16 || keyLike(value);
}

/** Each assigned secret in `text`: where it starts, the name part, and the value with its quotes. */
function assignedSecrets(text: string): Array<{ index: number; name: string; value: string; whole: string }> {
  const found: Array<{ index: number; name: string; value: string; whole: string }> = [];
  for (const match of text.matchAll(ASSIGNED)) {
    const { quote, quoted, open, bare } = match.groups!;
    const whole = match[0];
    const value = quoted ?? bare;
    // The opening quote of a value that never closes stays with the name.
    const name = match.groups!.name + (open ?? '');
    // A plain name followed by ( or [ is code (`fetchTokenFromServer(user)`);
    // a value that looks like a key stays a key whatever follows it.
    const next = text[match.index + whole.length];
    if (bare !== undefined && (next === '(' || next === '[') && /^[A-Za-z_]+$/.test(bare)) continue;
    if (looksSecret(value, quote !== undefined)) found.push({ index: match.index, name, value: quote ? `${quote}${value}${quote}` : value, whole });
  }
  return found;
}

/** Names the kinds of secret that `text` appears to contain. */
export function findSecrets(text: string): string[] {
  const found = SPECIFIC_SECRETS.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
  if (found.length > 0) return found;
  return assignedSecrets(text).length ? ['assigned secret'] : [];
}

const REMOVED = '[secret removed]';

/**
 * `text` with every secret the patterns above find replaced, and how many.
 * Uses the same list as `findSecrets`, so what the checks catch is also what
 * is removed. An assigned secret keeps its name (`token = [secret removed]`),
 * so the reader still sees what was there.
 */
export function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  const remove = (pattern: RegExp) => { out = out.replace(pattern, () => { count++; return REMOVED; }); };
  // A private key is removed through to its end line, not just its header.
  remove(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g);
  for (const [, pattern] of SPECIFIC_SECRETS) remove(new RegExp(pattern.source, 'g'));
  // From the end, so earlier positions stay right as the text changes.
  for (const secret of assignedSecrets(out).reverse()) {
    const quote = /^["'`]/.test(secret.value) ? secret.value[0] : '';
    out = `${out.slice(0, secret.index)}${secret.name}${quote}${REMOVED}${quote}${out.slice(secret.index + secret.whole.length)}`;
    count++;
  }
  return { text: out, count };
}

/**
 * Writes `text` as one step, so a full disk never leaves the file cut short.
 * A link is not followed: what it points to may not be this project's.
 */
function writeFile(file: string, text: string, report: SyncReport): boolean {
  if (isLink(file)) {
    report.problems.push(`${path.basename(file)} is a link, so ACP leaves it alone. Add the change to the file it points to, or replace the link with a file.`);
    return false;
  }
  replaceFile(file, text);
  return true;
}

/**
 * Brings AGENTS.md and CLAUDE.md in line with `.acp/`.
 *
 * With `check: true` nothing is written; the report says what would change.
 * CI uses that to fail a pull request whose block is out of date or was
 * edited by hand.
 */
export function syncProject(root: string, options: { check?: boolean } = {}): SyncReport {
  const memory = loadProjectMemory(root);
  const report: SyncReport = { agents: 'unchanged', claude: 'unchanged', truncated: false, problems: [] };

  // Check before anything is written, so a secret never leaves `.acp/`.
  for (const kind of findSecrets(memory.knowledge)) report.problems.push(`${kind} found in .acp/knowledge.md. Remove it, then sync again.`);
  for (const rule of memory.rules) {
    for (const kind of findSecrets(`${rule.body}\n${rule.check ?? ''}`)) report.problems.push(`${kind} found in .acp/rules/${rule.name}.md. Remove it, then sync again.`);
  }
  for (const file of memory.refused ?? []) report.problems.push(`${file} is a link, or is in a linked folder, so ACP did not read it. Replace the link with the file itself.`);
  if (report.problems.length > 0) return report;

  // Nothing to share yet. Do not add an empty block to someone's AGENTS.md.
  if (!memory.knowledge && memory.rules.length === 0) return report;

  const summary = buildSummary(memory);
  report.truncated = summary.truncated;

  const agentsPath = path.join(root, 'AGENTS.md');
  const agentsFile = readMemoryFile(agentsPath);
  if (agentsFile.state === 'text' || agentsFile.state === 'missing') {
    const agents = syncBlock(agentsFile.state === 'text' ? agentsFile.text : null, summary.text);
    report.agents = agents.status;
    if (agents.status === 'conflict') {
      report.problems.push('AGENTS.md: the ACP block was edited by hand. Move that edit into .acp/, restore the block, then sync again.');
    } else if (agents.status !== 'unchanged' && !options.check && !writeFile(agentsPath, agents.text, report)) {
      report.agents = 'refused';
    }
  } else {
    report.agents = 'refused';
    report.problems.push(unreadable('AGENTS.md', agentsFile));
  }

  const claudePath = path.join(root, 'CLAUDE.md');
  const claudeFile = readMemoryFile(claudePath);
  // A CLAUDE.md that is a link to AGENTS.md already gives Claude Code the block.
  if (claudeFile.state !== 'text' && claudeFile.state !== 'missing') {
    report.claude = 'refused';
    report.problems.push(unreadable('CLAUDE.md', claudeFile));
  } else if (!sameFile(claudePath, agentsPath)) {
    const before = claudeFile.state === 'text' ? claudeFile.text : null;
    const claude = ensureClaudeImport(before);
    if (claude.changed) {
      report.claude = before === null ? 'created' : 'updated';
      if (!options.check && !writeFile(claudePath, claude.text, report)) report.claude = 'refused';
    }
  }

  return report;
}

function unreadable(name: string, file: { state: 'not-utf8' } | { state: 'unreadable'; reason: string }): string {
  return file.state === 'not-utf8'
    ? `${name} is not UTF-8 text, so ACP leaves it alone. Save it as UTF-8, then sync again.`
    : `${name} could not be read (${file.reason}), so ACP leaves it alone. Make it readable, then sync again.`;
}

function sameFile(a: string, b: string): boolean {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}
