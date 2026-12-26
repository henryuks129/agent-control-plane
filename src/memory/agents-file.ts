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
import { isLink, loadProjectMemory, readUtf8, type ProjectMemory } from './store.js';

export type BlockStatus = 'created' | 'updated' | 'unchanged' | 'conflict';

export interface SyncReport {
  agents: BlockStatus;
  claude: 'created' | 'updated' | 'unchanged';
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
export function syncBlock(existing: string | null, summary: string): { text: string; status: BlockStatus } {
  if (existing === null) return { text: `${renderBlock(summary)}\n`, status: 'created' };
  const eol = lineEnding(existing);
  const block = renderBlock(summary, eol);

  const found = BLOCK.exec(existing);
  if (!found) return { text: `${existing}${gapBefore(existing, eol)}${block}${eol}`, status: 'updated' };

  const [whole, recordedHash, written] = found;
  // The hash is of the text with plain \n, as ACP made it.
  const inner = written.replace(/\r\n/g, '\n');
  if (hashOf(inner) !== recordedHash) return { text: existing, status: 'conflict' };
  if (inner === summary) return { text: existing, status: 'unchanged' };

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
const SECRET_WORD = String.raw`(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|token|password|passwd|pwd)`;
const ASSIGNED_NAME = String.raw`(?<![A-Za-z0-9_.$-])[A-Za-z0-9_.-]*?${SECRET_WORD}(?![A-Za-z0-9])["']?\s*(?::=|=>|[:=])\s*`;
// A bare value looks like a key: long, letters and digits, and not the start
// of code such as `user.token` or `fetchToken(user)`.
const BARE_VALUE = String.raw`[A-Za-z0-9_\-/+][A-Za-z0-9_\-/+=]{15,}(?![A-Za-z0-9_\-/+=.(\[])`;
// A quoted value may be any text without spaces; whether it is a secret is
// decided by `looksSecret`.
const QUOTED_VALUE = String.raw`(?<quote>["'])(?<quoted>[^"'\s]{8,})\k<quote>`;
const ASSIGNED = new RegExp(String.raw`(?<name>${ASSIGNED_NAME})(?:${QUOTED_VALUE}|(?<bare>${BARE_VALUE}))`, 'gi');

// Text people put where a key will go, and references to a key kept
// elsewhere. Flagging these would teach people to ignore the check.
const PLACEHOLDER = /your|example|placeholder|changeme|change[_-]me|replace|redacted|dummy|sample|^x+$|^\*+$|^<|^\$|^\{\{|^%|^\.\.\./i;

function looksSecret(value: string, quoted: boolean): boolean {
  if (PLACEHOLDER.test(value)) return false;
  const letters = /[A-Za-z]/.test(value);
  const digits = /\d/.test(value);
  // Bare: letters with digits, or the characters base64 keys use (a value
  // starting with / is a file path), or a run too long for a name.
  if (!quoted) return (letters && digits) || (/[/+=]/.test(value) && !value.startsWith('/')) || value.length >= 32;
  // A quoted word such as "Password" or "access-token" is a label; a mix of
  // letters with digits or symbols, or a long run, is not.
  return (letters && digits) || /[^A-Za-z0-9_-]/.test(value) || value.length >= 20;
}

/** Each assigned secret in `text`: where it starts, the name part, and the value with its quotes. */
function assignedSecrets(text: string): Array<{ index: number; name: string; value: string; whole: string }> {
  const found: Array<{ index: number; name: string; value: string; whole: string }> = [];
  for (const match of text.matchAll(ASSIGNED)) {
    const { name, quote, quoted, bare } = match.groups!;
    const whole = match[0];
    const value = quoted ?? bare;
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
    const quote = /^["']/.test(secret.value) ? secret.value[0] : '';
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
  for (const file of memory.refused ?? []) report.problems.push(`${file} points outside the project, so ACP did not read it. Replace the link with the file itself.`);
  if (report.problems.length > 0) return report;

  // Nothing to share yet. Do not add an empty block to someone's AGENTS.md.
  if (!memory.knowledge && memory.rules.length === 0) return report;

  const summary = buildSummary(memory);
  report.truncated = summary.truncated;

  const agentsPath = path.join(root, 'AGENTS.md');
  const agentsText = readUtf8(agentsPath);
  if (agentsText === undefined) {
    report.problems.push('AGENTS.md is not UTF-8 text, so ACP leaves it alone. Save it as UTF-8, then sync again.');
  } else {
    const agents = syncBlock(agentsText, summary.text);
    report.agents = agents.status;
    if (agents.status === 'conflict') {
      report.problems.push('AGENTS.md: the ACP block was edited by hand. Move that edit into .acp/, restore the block, then sync again.');
    } else if (agents.status !== 'unchanged' && !options.check) {
      writeFile(agentsPath, agents.text, report);
    }
  }

  const claudePath = path.join(root, 'CLAUDE.md');
  const before = readUtf8(claudePath);
  // A CLAUDE.md that is a link to AGENTS.md already gives Claude Code the block.
  if (before === undefined) report.problems.push('CLAUDE.md is not UTF-8 text, so ACP leaves it alone. Save it as UTF-8, then sync again.');
  else if (!sameFile(claudePath, agentsPath)) {
    const claude = ensureClaudeImport(before);
    if (claude.changed) {
      report.claude = before === null ? 'created' : 'updated';
      if (!options.check) writeFile(claudePath, claude.text, report);
    }
  }

  return report;
}

function sameFile(a: string, b: string): boolean {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}
