// What the composer's + adds to one message: uploaded files, folders of the
// project, skills and MCP servers.
//
// Uploads wait in ACP's data folder. When a message uses them they are
// copied into the thread's worktree under `.acp/local/attachments/`, which
// Git is told to ignore there, so the agent can open them (its sandbox
// allows its worktree) and they never become part of the change. Chosen
// skills are attached the same way design skills are. The agent is told
// about all of it in a short block after the person's own words; the
// person's words are kept apart, for the page to show as written.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { attachSkills, availableSkills, type DesignSkill } from '../design/skills.js';
import { loadMcp } from '../skills/import.js';
import type { Attachment, AttachmentUpload, MessageContext, TurnContext } from './contracts.js';

const exec = promisify(execFile);

export const ATTACHMENT_LIMIT_BYTES = 10 * 1024 * 1024;
const ATTACHMENTS_IN_WORKTREE = '.acp/local/attachments';
/** Starts the block the agent gets after the person's words; the page shows only the words. */
export const CONTEXT_MARKER = '\n\n# Added to this message\n';

export class ContextError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const ID = /^[a-f0-9]{16}$/;
const uploads = (dataDir: string) => path.join(dataDir, 'attachments');

/** A file name only: no folders, nothing hidden, nothing Git or a shell treats specially. */
function safeName(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/')).replace(/[^\w.\- ]/g, '_').replace(/^\.+/, '').trim();
  return (base || 'file').slice(0, 120);
}

export function saveAttachment(dataDir: string, upload: Partial<AttachmentUpload>): Attachment {
  if (typeof upload.name !== 'string' || typeof upload.data !== 'string') throw new ContextError(400, 'An attachment needs a name and its data');
  const bytes = Buffer.from(upload.data, 'base64');
  if (bytes.length > ATTACHMENT_LIMIT_BYTES) throw new ContextError(413, `Attachments can be up to ${ATTACHMENT_LIMIT_BYTES / 1024 / 1024} MB`);
  const id = randomBytes(8).toString('hex');
  const meta: Attachment = { id, name: safeName(upload.name), type: typeof upload.type === 'string' ? upload.type.slice(0, 100) : 'application/octet-stream', size: bytes.length };
  const folder = path.join(uploads(dataDir), id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, meta.name), bytes);
  fs.writeFileSync(path.join(folder, 'meta.json'), JSON.stringify(meta));
  return meta;
}

function readAttachment(dataDir: string, id: string): Attachment {
  if (!ID.test(id)) throw new ContextError(400, `No attachment "${id}"`);
  try {
    return JSON.parse(fs.readFileSync(path.join(uploads(dataDir), id, 'meta.json'), 'utf8')) as Attachment;
  } catch {
    throw new ContextError(400, `No attachment "${id}". Add the file again`);
  }
}

export interface ResolvedContext {
  attachments: Attachment[];
  folders: string[];
  skills: DesignSkill[];
  mcp: string[];
}

const names = (value: unknown, field: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new ContextError(400, `${field} must be a list of names`);
  return [...new Set(value as string[])];
};

/** Checks every name against what exists, so a mistake is refused before an agent or a worktree starts. */
export function resolveContext(root: string, dataDir: string, input: unknown): ResolvedContext | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new ContextError(400, 'context must be an object');
  const raw = input as MessageContext;
  const attachments = names(raw.attachments, 'attachments').map(id => readAttachment(dataDir, id));
  const folders = names(raw.folders, 'folders').map(folder => {
    const clean = folder.replace(/\\/g, '/').replace(/\/+$/, '');
    const full = path.resolve(root, clean);
    if (path.isAbsolute(clean) || !full.startsWith(root + path.sep)) throw new ContextError(400, `${folder} is not inside this project`);
    if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) throw new ContextError(400, `There is no folder ${clean} in this project`);
    return path.relative(root, full).split(path.sep).join('/');
  });
  const available = availableSkills(root);
  const skills = names(raw.skills, 'skills').map(name => available.find(skill => skill.name === name) ?? (() => { throw new ContextError(400, `No skill called "${name}"`); })());
  const servers = loadMcp(root);
  const mcp = names(raw.mcp, 'mcp').map(name => { if (!servers[name]) throw new ContextError(400, `No MCP server called "${name}". Bring it in with acp import`); return name; });
  if (!attachments.length && !folders.length && !skills.length && !mcp.length) return null;
  return { attachments, folders, skills, mcp };
}

/** Copies the files and skills into the worktree, hidden from Git there. */
export async function placeContext(worktree: string, dataDir: string, context: ResolvedContext): Promise<void> {
  if (context.attachments.length) {
    const target = path.join(worktree, ATTACHMENTS_IN_WORKTREE);
    fs.mkdirSync(target, { recursive: true });
    for (const file of context.attachments) fs.copyFileSync(path.join(uploads(dataDir), file.id, file.name), path.join(target, `${file.id}-${file.name}`));
    // `info/exclude` is never committed, so the person's repository is unchanged.
    const { stdout } = await exec('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: worktree });
    const exclude = path.resolve(worktree, stdout.trim());
    const line = `/${ATTACHMENTS_IN_WORKTREE}/`;
    const existing = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (!existing.split('\n').includes(line)) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.writeFileSync(exclude, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`);
    }
  }
  if (context.skills.length) await attachSkills(worktree, context.skills);
}

/** The block the agent reads after the person's words. */
export function contextBlock(context: ResolvedContext): string {
  const lines: string[] = [];
  if (context.attachments.length) lines.push(`Files the person attached, in your worktree: ${context.attachments.map(file => `${ATTACHMENTS_IN_WORKTREE}/${file.id}-${file.name}`).join(', ')}. Read them; do not commit them.`);
  if (context.folders.length) lines.push(`Look at these folders first: ${context.folders.join(', ')}.`);
  if (context.skills.length) lines.push(`Read and follow these skills (folders under .claude/skills and .agents/skills, each with a SKILL.md): ${context.skills.map(skill => skill.name).join(', ')}.`);
  if (context.mcp.length) lines.push(`Use these MCP servers if your setup has them: ${context.mcp.join(', ')}.`);
  return `${CONTEXT_MARKER}${lines.map(line => `- ${line}`).join('\n')}`;
}

export function toTurnContext(context: ResolvedContext): TurnContext {
  return { attachments: context.attachments, folders: context.folders, skills: context.skills.map(skill => skill.name), mcp: context.mcp };
}

const contextFile = (dataDir: string, sessionId: string, turn: number) => path.join(dataDir, 'sessions', sessionId, `context-${turn}.json`);

export function saveTurnContext(dataDir: string, sessionId: string, turn: number, context: TurnContext) {
  fs.mkdirSync(path.dirname(contextFile(dataDir, sessionId, turn)), { recursive: true });
  fs.writeFileSync(contextFile(dataDir, sessionId, turn), JSON.stringify(context));
}

export function readTurnContext(dataDir: string, sessionId: string, turn: number): TurnContext | null {
  try { return JSON.parse(fs.readFileSync(contextFile(dataDir, sessionId, turn), 'utf8')) as TurnContext; } catch { return null; }
}

/** The person's own words of a turn: the request without the block acp added. */
export function ownWords(request: string): string {
  const at = request.indexOf(CONTEXT_MARKER);
  return at === -1 ? request : request.slice(0, at);
}
