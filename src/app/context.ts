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
import { forApp } from '../sessions/app-text.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { addIgnoreLine } from '../skills/files.js';
import { lockGitRepository, LockBusy } from '../skills/import.js';
import { attachSkills, availableSkills, CHOSEN_SCOPE, SkillNotAttached, skillFoldersOf, type DesignSkill } from '../design/skills.js';
import { loadAllMcp } from '../skills/import.js';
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
// The bytes keep a fixed name, apart from meta.json, whatever the upload was called.
const payload = (dataDir: string, id: string) => path.join(uploads(dataDir), id, 'data');

/** True when `target` is `root` or inside it once every link is followed. */
export function insideReally(root: string, target: string): boolean {
  let real: string;
  let top: string;
  try { real = fs.realpathSync(target); top = fs.realpathSync(root); } catch { return false; }
  return real === top || real.startsWith(top + path.sep);
}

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
  fs.writeFileSync(path.join(folder, 'data'), bytes);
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
    // A link inside the project can lead anywhere; only where it really leads counts.
    if (!insideReally(root, full)) throw new ContextError(400, `${folder} leads outside this project`);
    return path.relative(root, full).split(path.sep).join('/');
  });
  const available = availableSkills(root);
  const skills = names(raw.skills, 'skills').map(name => available.find(skill => skill.name === name) ?? (() => { throw new ContextError(400, `No skill called "${name}"`); })());
  const servers = loadAllMcp(root);
  const mcp = names(raw.mcp, 'mcp').map(name => { if (!Object.hasOwn(servers, name)) throw forApp(new ContextError(400, `No MCP server called "${name}". Bring it in with acp import`), 'no-mcp', `No MCP server called "${name}" is set up for acp.`); return name; });
  if (!attachments.length && !folders.length && !skills.length && !mcp.length) return null;
  return { attachments, folders, skills, mcp };
}

/** Copies the files and skills into the worktree, hidden from Git there. */
/** The skills chosen for this turn, and only those, are in the worktree. */
export async function syncChosenSkills(worktree: string, skills: DesignSkill[], agent?: string): Promise<void> {
  // A chosen skill that cannot be copied refuses the turn, by name, before
  // anything changes: the agent must never be told to read a skill that is
  // not there.
  try {
    await attachSkills(worktree, skills, undefined, { scope: CHOSEN_SCOPE, strict: true, readBy: agent ? skillFoldersOf(agent) : undefined });
  } catch (error) {
    if (error instanceof SkillNotAttached) throw new ContextError(400, error.message);
    throw error;
  }
}

// An import holds the lock for well under a second; one left behind by a
// stopped import is never taken over, so the turn is refused after a wait.
const LOCK_WAIT_MS = 5000;

async function repositoryLock(worktree: string): Promise<(() => void) | null> {
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { return lockGitRepository(worktree); } catch (error) {
      if (!(error instanceof LockBusy)) throw error;
      if (Date.now() > until) throw new ContextError(409, `${error.message} acp did not add the attachments.`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/** Who reads the files, and whether the turn was stopped meanwhile. */
export interface PlaceOptions {
  /** The agent that runs the turn, so a chosen skill is checked where it reads skills. */
  agent?: string;
  /** True once the turn was stopped; checked after any wait and before anything is written. */
  stopped?: () => boolean;
}

export async function placeContext(worktree: string, dataDir: string, context: ResolvedContext, options: PlaceOptions = {}): Promise<void> {
  // Files this call put there, taken out again if it fails, so a refused turn leaves no inputs behind for a later one.
  const placed: string[] = [];
  for (const folder of context.folders) {
    const target = path.resolve(worktree, folder);
    if (!target.startsWith(path.resolve(worktree) + path.sep) || !insideReally(worktree,target) || !fs.statSync(target).isDirectory()) throw new ContextError(400, folder + ' is not available in this thread checkout');
  }
  try {
    const stopped = () => new ContextError(409, 'The turn was stopped before its files and skills were put in place.');
    if (context.attachments.length) {
      // Excluded before anything is copied, so no attachment is ever visible to Git.
      // `info/exclude` is never committed, so the person's repository is unchanged.
      const { stdout } = await exec('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: worktree });
      const exclude = path.resolve(worktree, stdout.trim());
      // `acp import` writes the same file under the repository lock, so this
      // waits for that lock: a list read before an import changed it would
      // otherwise replace the import's lines.
      const release = await repositoryLock(worktree);
      try {
        // A stop asked for during the wait is honoured before anything is written.
        if (options.stopped?.()) throw stopped();
        addIgnoreLine(exclude, `/${ATTACHMENTS_IN_WORKTREE}/`);
      } finally { release?.(); }
      // Checked after the wait, right before copying: a folder on the way
      // replaced with a link meanwhile is refused.
      const target = realFolderIn(worktree, ATTACHMENTS_IN_WORKTREE);
      for (const file of context.attachments) {
        const destination = path.join(target, `${file.id}-${file.name}`);
        const there = fs.lstatSync(destination, { throwIfNoEntry: false });
        if (there?.isSymbolicLink()) throw new ContextError(400, `${ATTACHMENTS_IN_WORKTREE}/${file.id}-${file.name} is a link in this repository, so acp will not write through it`);
        // An earlier turn's copy of the same upload stays; only new copies are this call's.
        if (there) {
          if (!there.isFile() || !fs.readFileSync(destination).equals(fs.readFileSync(payload(dataDir, file.id)))) throw new ContextError(409, 'An earlier copy of this attachment was changed; add it again');
          continue;
        }
        placed.push(destination);
        fs.copyFileSync(payload(dataDir, file.id), destination);
      }
    }
    // Every turn sets the chosen skills, none included, so a skill chosen for
    // an earlier turn does not stay. Its own scope keeps the worker's
    // automatic design skills from withdrawing these.
    if (options.stopped?.()) throw stopped();
    await syncChosenSkills(worktree, context.skills, options.agent);
  } catch (error) {
    for (const file of placed) fs.rmSync(file, { force: true });
    throw error;
  }
}


/**
 * `relative` under `worktree`, made one folder at a time. A repository can
 * carry a link where one of these folders goes; writing through it would
 * put the person's file outside the worktree, so that is refused.
 */
function realFolderIn(worktree: string, relative: string): string {
  let current = worktree;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) fs.mkdirSync(current);
    else if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ContextError(400, `${path.relative(worktree, current).split(path.sep).join('/')} is a link or a file in this repository, so acp will not put attachments there`);
  }
  return current;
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

/** The names alone, as they were checked: enough to find the same things again when a queued message starts. */
export function toMessageContext(context: ResolvedContext): MessageContext {
  return { attachments: context.attachments.map(file => file.id), folders: context.folders, skills: context.skills.map(skill => skill.name), mcp: context.mcp };
}

const contextFile = (dataDir: string, sessionId: string, turn: number) => path.join(dataDir, 'sessions', sessionId, `context-${turn}.json`);

/** Removes what an earlier try at this turn saved: a turn taken back gives its number to the next one. */
export const forgetTurnContext = (dataDir: string, sessionId: string, turn: number) => fs.rmSync(contextFile(dataDir, sessionId, turn), { force: true });

/** What a turn was given, and the person's own words, kept apart from the request the agent got. */
export interface SavedTurn { context: TurnContext; words: string }

export function saveTurnContext(dataDir: string, sessionId: string, turn: number, saved: SavedTurn) {
  fs.mkdirSync(path.dirname(contextFile(dataDir, sessionId, turn)), { recursive: true });
  fs.writeFileSync(contextFile(dataDir, sessionId, turn), JSON.stringify(saved));
}

export function readTurnContext(dataDir: string, sessionId: string, turn: number): SavedTurn | null {
  try {
    const saved = JSON.parse(fs.readFileSync(contextFile(dataDir, sessionId, turn), 'utf8')) as SavedTurn;
    return saved && typeof saved.words === 'string' && saved.context ? saved : null;
  } catch {
    return null;
  }
}


/** Save the display record before placing inputs: a failed record write leaves the worktree untouched. */
export async function prepareTurnContext(worktree: string, dataDir: string, sessionId: string, turn: number, context: ResolvedContext, words: string, options: PlaceOptions = {}): Promise<void> {
  saveTurnContext(dataDir,sessionId,turn,{context:toTurnContext(context),words});
  try {await placeContext(worktree,dataDir,context,options);}
  catch(error) {fs.rmSync(contextFile(dataDir,sessionId,turn),{force:true});throw error;}
}
