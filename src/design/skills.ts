// The design skills ACP ships, and how they reach an agent (ADR-0008 §9k).
//
// A skill is a folder of instructions written by someone else. An agent
// follows it with the user's permissions, so ACP treats a skill like code:
//   - each one is copied into this repository at one reviewed commit;
//   - only instruction files are shipped, never scripts, programs or media;
//   - a digest of the files is recorded, so an unreviewed edit fails a test.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSkill, writeSkillFile, type SkillFile } from '../skills/import.js';
import { approvedLink, hasRegularManifest, skillFileFilter, replaceFile } from '../skills/files.js';


export interface DesignSkill {
  name: string;
  /** `owner/name` on GitHub. */
  repository: string;
  /** The full commit the shipped copy was taken from. */
  commit: string;
  /** The folder inside that repository. */
  source: string;
  licence: string;
  /** `default` applies to every design task; `on-request` needs a keyword. */
  role: 'default' | 'on-request';
  keywords: string[];
  /** One line for the agent and the user: what the skill is for. */
  summary: string;
  /** `treeDigest` of the shipped folder at review time. */
  digest: string;
  /** Where the files are, for a skill that is not one of the shipped ones. */
  dir?: string;
}

/** `false` turns design skills off; a list names exactly the skills to use. */
export type DesignSetting = boolean | string[] | undefined;

// The folders the supported agents already look in. Claude Code reads the
// first; Codex and OpenCode read the second.
const SKILL_FOLDERS = ['.claude/skills', '.agents/skills'];

/** Where an agent reads skills from, when ACP knows; otherwise undefined. */
export function skillFoldersOf(agent: string): string[] | undefined {
  if (agent === 'claude') return ['.claude/skills'];
  if (agent === 'codex') return ['.agents/skills'];
  return undefined;
}

// Left inside each folder ACP creates, so a later run can tell its own copy
// (safe to refresh) from a skill the project keeps under the same name.
const MARKER = '.acp-attached';
const RESERVED_IGNORE = '.gitignore';
// Where a call builds its copies before swapping them in.
const STAGING_PREFIX = '.acp-staging-';

export interface AttachResult {
  attached: string[];
  skipped: string[];
  /** Staging folders left behind because they could not be removed; nothing in them is in use. */
  kept?: string[];
}

/** A skill a caller required (`strict`) that cannot be copied. */
export class SkillNotAttached extends Error {
  constructor(readonly skill: string, readonly problem: string) { super(`${skill} cannot be attached: ${problem}.`); }
}

/** The caller that holds the skills a person chose for a turn. */
export const CHOSEN_SCOPE = 'chosen';

/** Where the shipped skills live. Found by walking up, so it works from `src/` and from `dist/`. */
export function catalogDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, 'design-library', 'skills');
    if (fs.existsSync(path.join(candidate, 'skills.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('The design skills (design-library/skills) are missing from this ACP installation.');
    dir = parent;
  }
}

export function loadCatalog(dir = catalogDir()): DesignSkill[] {
  return (JSON.parse(fs.readFileSync(path.join(dir, 'skills.json'), 'utf8')) as { skills: DesignSkill[] }).skills;
}

/**
 * A project's own skills: each folder in `.acp/skills/` that has a SKILL.md.
 * They are the project's files, committed and reviewed by its own people, so
 * ACP does not pin or digest them.
 */
export function loadProjectSkills(root: string): DesignSkill[] {
  const base = path.join(root, '.acp', 'skills');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true })
    // `existsSync` follows links, so a skill linked in by `acp import --link` counts too.
    // A name starting with a dot is never a skill: `acp import` builds a new
    // skill in `.name.importing` and only then moves it into place.
    // A link counts only when `acp import --link` made it, and SKILL.md must
    // be a real file: either kind of link could point anywhere.
    .filter(entry => !entry.name.startsWith('.')
      && (entry.isDirectory() || (entry.isSymbolicLink() && approvedLink(root, entry.name)))
      && hasRegularManifest(path.join(base, entry.name)))
    .map(entry => {
      const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(base, entry.name, 'SKILL.md'), 'utf8'))?.[1] ?? '';
      const field = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(header)?.[1].trim().replace(/^["']|["']$/g, '') ?? '';
      const keywords = field('keywords').replace(/^\[|\]$/g, '').split(',').map(word => word.trim().toLowerCase()).filter(Boolean);
      return {
        name: entry.name,
        repository: 'this project',
        commit: '',
        source: `.acp/skills/${entry.name}`,
        licence: '-',
        // With no keywords the project wants it on every design task.
        role: keywords.length ? 'on-request' as const : 'default' as const,
        keywords,
        summary: field('description') || 'a skill kept in this project.',
        digest: '',
        dir: path.join(base, entry.name),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Every skill a task in this project can get. The project's own come first and win on a shared name. */
export function availableSkills(root: string, catalog = loadCatalog()): DesignSkill[] {
  const own = loadProjectSkills(root);
  return [...own, ...catalog.filter(skill => !own.some(mine => mine.name === skill.name))];
}

function filesUnder(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? filesUnder(path.join(dir, entry.name), base) : [path.relative(base, path.join(dir, entry.name))])
    .sort();
}

/** One hash for a whole folder: it covers every file's name and content. */
export function treeDigest(dir: string): string {
  const hash = createHash('sha256');
  for (const file of filesUnder(dir)) {
    // Forward slashes, so the digest is the same on Windows.
    hash.update(`${file.split(path.sep).join('/')}\0`);
    hash.update(fs.readFileSync(path.join(dir, file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function selectSkills(catalog: DesignSkill[], request: string, setting?: DesignSetting): DesignSkill[] {
  if (setting === false) return [];
  if (Array.isArray(setting)) return catalog.filter(skill => setting.includes(skill.name));
  const text = request.toLowerCase();
  // Each extra skill costs the agent context, so the specialised ones are
  // added only when the request is about their kind of work.
  return catalog.filter(skill => skill.role === 'default' || skill.keywords.some(keyword => text.includes(keyword)));
}

export function loadDesignSetting(root: string): DesignSetting {
  const file = path.join(root, '.acp', 'settings.json');
  if (!fs.existsSync(file)) return undefined;
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { designSkills?: DesignSetting }).designSkills;
  } catch (error) {
    throw new Error(`.acp/settings.json is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Copies skills into a worktree. Never the project folder: the user's own
 * files stay as they are, and the copies are hidden from Git so they cannot
 * end up in a commit or a pull request.
 *
 * Each copy carries its own `.gitignore` holding `*`, which hides the folder
 * and everything in it from Git in this worktree only. No Git setting and no
 * shared ignore list is changed, so one worktree can never hide or expose
 * another's files, and nothing has to be taken back from Git later.
 *
 * `scope` names the caller. The marker lists every caller that wants the
 * copy, and a copy is removed only when none of them does, so the skills
 * chosen for a turn and the ones picked automatically for design work never
 * remove each other.
 *
 * One call is all or nothing. Planning only reads. New copies are built in a
 * staging folder; then every change (each copy swapped in, each copy removed,
 * each marker rewritten) is recorded with how to undo it, and a failure undoes
 * them all, newest first. A call that fails leaves every earlier copy, and
 * every caller's claim on it, as it was.
 *
 * `strict` refuses the whole call, before anything changes, when a skill
 * cannot be copied (no real SKILL.md, or a file that looks like a secret or
 * is too large): the skills a person chose must all be there or the turn must
 * not start. Without it such a skill is skipped, as design work always did.
 *
 * Clearing a selection never goes through a linked `.claude` or `.agents`
 * folder: there is nothing of ACP's to withdraw behind a link. Writing new
 * copies through one is refused.
 */
export async function attachSkills(worktree: string, skills: DesignSkill[], dir = catalogDir(), options: { scope?: string; strict?: boolean; readBy?: string[] } = {}): Promise<AttachResult> {
  const scope = options.scope ?? 'design';
  const attached: string[] = [];
  const skipped: string[] = [];
  const linkedParent = (folder: string) => {
    for (let part = folder; part !== '.'; part = path.dirname(part)) {
      try { if (fs.lstatSync(path.join(worktree, part)).isSymbolicLink()) return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return false;
  };
  const safe = () => {
    if (SKILL_FOLDERS.some(linkedParent)) throw new Error('A symbolic link in an agent skill folder is not safe to write through.');
  };
  if (skills.length) safe();
  const folders = SKILL_FOLDERS.filter(folder => !linkedParent(folder));
  const owned = (target: string) => { try { return !fs.lstatSync(target).isSymbolicLink() && fs.lstatSync(path.join(target, MARKER)).isFile(); } catch { return false; } };
  const exists = (target: string) => { try { fs.lstatSync(target); return true; } catch { return false; } };
  // Markers from earlier builds carry no scopes; those copies were automatic.
  // A marker that cannot be read is an error, so its claim is never guessed;
  // only a readable marker from an earlier build falls back to `design`.
  const markerOf = (target: string): { source?: string; scopes: string[] } => {
    const text = fs.readFileSync(path.join(target, MARKER), 'utf8');
    try {
      const data = JSON.parse(text);
      if (Array.isArray(data?.scopes)) return { source: data.source, scopes: data.scopes.filter((item: unknown): item is string => typeof item === 'string') };
      return { source: data?.source, scopes: [typeof data?.scope === 'string' ? data.scope : 'design'] };
    } catch { return { scopes: ['design'] }; }
  };
  const markerText = (source: string | undefined, scopes: string[]) => JSON.stringify({ source, scopes }) + '\n';
  const ownedByProject = (target: string) => exists(target) && !owned(target);
  // The copy's own ignore file and ACP's marker are written by ACP. A skill
  // file of either name, in any letter case (one name on a Mac or Windows
  // disk), is left out so it can never replace them.
  const reserved = (file: string) => [RESERVED_IGNORE, MARKER].includes(file.split(path.sep)[0].toLowerCase());

  // A chosen skill the project keeps itself is only left to the project when
  // the project's folder is a real skill: a folder of that name with no
  // SKILL.md would leave the agent told to read a skill that is not there.
  const usableProjectSkill = (name: string, targets: string[]) => {
    const mine = targets.filter(ownedByProject);
    // The agent must find the project's skill where it reads skills.
    for (const folder of options.readBy ?? []) {
      const target = targets.find(item => path.dirname(item) === path.join(worktree, folder));
      if (!target || !ownedByProject(target) || !hasRegularManifest(target)) throw new SkillNotAttached(name, `the agent reads skills from ${folder}, and this repository's own skill of that name is not there`);
    }
    // None left means the project's folder went away after planning skipped
    // this skill, so nothing would be there for the agent to read.
    if (!mine.length) throw new SkillNotAttached(name, 'the folder of that name in this repository went away while skills were being attached; try again');
    if (!mine.every(hasRegularManifest)) throw new SkillNotAttached(name, 'a folder of that name in this repository has no SKILL.md that is a real file');
  };
  const keptForProject: Array<{ name: string; targets: string[] }> = [];

  // This caller's claim on a copy it no longer wants (a skill skipped or
  // refused) goes, and only that claim: a copy another caller chose stays
  // for that caller to withdraw.
  const withdraw = (target: string) => {
    const { source: from, scopes } = markerOf(target);
    if (!scopes.includes(scope)) return;
    const others = scopes.filter(item => item !== scope);
    if (others.length) rewrite.set(target, markerText(from, others));
    else remove.add(target);
  };

  // ---- Plan: reads only. ----
  const wanted = new Set(skills.map(skill => skill.name));
  const remove = new Set<string>();
  const rewrite = new Map<string, string>();
  const planned: Array<{ skill: DesignSkill; targets: string[]; files: Map<string, SkillFile> }> = [];
  for (const skill of skills) {
    if (!skill.name || skill.name === '.' || skill.name === '..' || /[\/\\\r\n]/.test(skill.name)) throw new Error('Invalid skill name.');
    const targets = SKILL_FOLDERS.map(folder => path.join(worktree, folder, skill.name));
    // The project's own skill of the same name wins, in every folder, so
    // agents never see two different skills under one name.
    if (targets.some(ownedByProject)) {
      if (options.strict) { usableProjectSkill(skill.name, targets); keptForProject.push({ name: skill.name, targets }); }
      targets.filter(owned).forEach(withdraw);
      skipped.push(skill.name);
      continue;
    }
    // A project skill may be a link into the person's own folder (`acp import
    // --link`). Copying from its real path gives the worktree real files, so
    // an edit there never reaches the original.
    const source = fs.realpathSync(skill.dir ?? path.join(dir, skill.name));
    const check: { files?: Map<string, SkillFile>; problem?: string } = hasRegularManifest(source) ? checkSkill(source) : { problem: 'it has no SKILL.md that is a real file' };
    if (!check.files) {
      if (options.strict) throw new SkillNotAttached(skill.name, check.problem ?? 'it cannot be read');
      targets.filter(owned).forEach(withdraw);
      skipped.push(skill.name);
      continue;
    }
    planned.push({ skill, targets, files: check.files });
  }
  // A copy this caller attached earlier and does not want now is withdrawn;
  // one another caller still wants only loses this caller's claim. A folder
  // that cannot be listed fails the call: a withdrawal must not be skipped.
  for (const folder of folders) {
    const base = path.join(worktree, folder);
    let names: string[];
    try { names = fs.readdirSync(base); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for (const name of names) {
      const target = path.join(base, name);
      if (wanted.has(name) || name.startsWith(STAGING_PREFIX) || !owned(target)) continue;
      const { source, scopes } = markerOf(target);
      if (!scopes.includes(scope)) continue;
      const others = scopes.filter(item => item !== scope);
      if (others.length) rewrite.set(target, markerText(source, others));
      else remove.add(target);
    }
  }

  // One staging folder per skill folder for this call, hidden from Git before
  // anything is in it. Copies taken out are moved into it, so an undo can put
  // them back and success removes them with it.
  const staging = new Map<string, string>();
  const stageIn = (target: string) => {
    const base = path.dirname(target);
    let folder = staging.get(base);
    if (!folder) {
      fs.mkdirSync(base, { recursive: true });
      folder = fs.mkdtempSync(path.join(base, STAGING_PREFIX));
      staging.set(base, folder);
      fs.writeFileSync(path.join(folder, '.gitignore'), '*\n');
    }
    return folder;
  };
  let moved = 0;
  const undo: Array<() => void> = [];
  const takeOut = (target: string) => {
    const aside = path.join(stageIn(target), 'old', String(moved++));
    fs.mkdirSync(path.dirname(aside), { recursive: true });
    fs.renameSync(target, aside);
    undo.push(() => fs.renameSync(aside, target));
  };
  let keepStaging = false;
  try {
    // ---- Build: writes only into staging. ----
    const built: Array<{ skill: DesignSkill; pairs: Array<{ target: string; copy: string }> }> = [];
    for (const { skill, targets, files } of planned) {
      safe();
      // Other callers that want this copy keep their claim on the new one.
      const scopes = [...new Set([...targets.filter(owned).flatMap(target => markerOf(target).scopes), scope])];
      const pairs = targets.map(target => {
        const copy = path.join(stageIn(target), 'new', skill.name);
        fs.mkdirSync(copy, { recursive: true });
        // The marker goes in first, then the ignore file, before any of the
        // skill's files, so Git never sees one of them.
        fs.writeFileSync(path.join(copy, MARKER), markerText(skill.repository, scopes));
        fs.writeFileSync(path.join(copy, '.gitignore'), '*\n');
        for (const [file, content] of files) {
          if (reserved(file)) continue;
          fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
          writeSkillFile(path.join(copy, file), content);
        }
        if (!hasRegularManifest(copy)) throw new Error(`${skill.name} has no SKILL.md after copying, so it was not attached.`);
        return { target, copy };
      });
      built.push({ skill, pairs });
    }

    // ---- Commit: every change is recorded with its undo. ----
    if (skills.length) safe();
    // Checked again before anything changes: the project's folder may have
    // changed while the copies were built.
    for (const { name, targets } of keptForProject) usableProjectSkill(name, targets);
    for (const { skill, pairs } of built) {
      // A project skill that appeared meanwhile still wins, and ACP's copy
      // beside it goes, as in planning.
      if (pairs.some(({ target }) => ownedByProject(target))) {
        if (options.strict) usableProjectSkill(skill.name, pairs.map(({ target }) => target));
        pairs.filter(({ target }) => owned(target)).forEach(({ target }) => withdraw(target));
        skipped.push(skill.name);
        continue;
      }
      for (const { target, copy } of pairs) {
        if (exists(target)) takeOut(target);
        fs.renameSync(copy, target);
        undo.push(() => fs.rmSync(target, { recursive: true, force: true }));
      }
      attached.push(skill.name);
    }
    for (const target of remove) if (owned(target)) takeOut(target);
    for (const [target, text] of rewrite) {
      const file = path.join(target, MARKER);
      const before = fs.readFileSync(file, 'utf8');
      // The undo is recorded first and the marker replaced as one step, so a
      // write that fails part-way can neither cut it short nor go unreverted.
      undo.push(() => { if (fs.readFileSync(file, 'utf8') !== before) replaceFile(file, before); });
      replaceFile(file, text);
    }
  } catch (error) {
    for (const step of undo.reverse()) {
      // An earlier copy that cannot go back is kept rather than deleted.
      try { step(); } catch { keepStaging = true; }
    }
    if (!keepStaging) for (const folder of staging.values()) fs.rmSync(folder, { recursive: true, force: true });
    if (keepStaging) throw new Error(`${error instanceof Error ? error.message : error}; earlier skill copies are kept in ${[...staging.values()].join(', ')}`);
    throw error;
  }
  // Done. A staging folder that cannot be removed now changes nothing the
  // agent sees, so it is reported, not thrown.
  const kept: string[] = [];
  for (const folder of staging.values()) {
    try { fs.rmSync(folder, { recursive: true, force: true }); } catch { kept.push(folder); }
  }
  return kept.length ? { attached, skipped, kept } : { attached, skipped };
}

/**
 * What the agent is told. This is what makes the skills work without the
 * user calling them: the agent is asked to follow them before it starts.
 */
export function skillsNote(skills: DesignSkill[]): string {
  if (skills.length === 0) return '';
  return [
    '# Design skills',
    `This is design work. Before changing anything, read and follow these skills. Each is a folder under ${SKILL_FOLDERS.join(' and ')} with a SKILL.md:`,
    ...skills.map(skill => `- ${skill.name}: ${skill.summary}`),
    'For the skills ACP ships, only the instructions are present. The helper scripts and programs they mention are not included: skip any step that needs one, and do not download them.',
    '',
  ].join('\n');
}
