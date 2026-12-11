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
import { readLinkedSkill, writeSkillFile } from '../skills/import.js';
import { approvedLink, hasRegularManifest, skillFileFilter } from '../skills/files.js';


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

// Left inside each folder ACP creates, so a later run can tell its own copy
// (safe to refresh) from a skill the project keeps under the same name.
const MARKER = '.acp-attached';
const RESERVED_IGNORE = '.gitignore';
// Where a call builds its copies before swapping them in.
const STAGING_PREFIX = '.acp-staging-';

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
 * Nothing already in place changes until every new copy is written: each is
 * built in a staging folder, the copies are swapped in together, and only
 * then are the copies this caller no longer wants withdrawn. A call that
 * fails leaves every earlier copy, and every caller's claim on it, as it was.
 */
export async function attachSkills(worktree: string, skills: DesignSkill[], dir = catalogDir(), options: { scope?: string } = {}): Promise<{ attached: string[]; skipped: string[] }> {
  const scope = options.scope ?? 'design';
  const attached: string[] = [];
  const skipped: string[] = [];
  const safe = () => {
    for (const folder of ['.claude', '.claude/skills', '.agents', '.agents/skills']) {
      try { if (fs.lstatSync(path.join(worktree, folder)).isSymbolicLink()) throw new Error('A symbolic link in an agent skill folder is not safe to write through.'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  };
  safe();
  const owned = (target: string) => { try { return !fs.lstatSync(target).isSymbolicLink() && fs.lstatSync(path.join(target, MARKER)).isFile(); } catch { return false; } };
  const exists = (target: string) => { try { fs.lstatSync(target); return true; } catch { return false; } };
  // Markers from earlier builds carry no scopes; those copies were automatic.
  const scopesOf = (target: string): string[] => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(target, MARKER), 'utf8'));
      if (Array.isArray(data?.scopes)) return data.scopes.filter((item: unknown): item is string => typeof item === 'string');
      return [typeof data?.scope === 'string' ? data.scope : 'design'];
    } catch { return ['design']; }
  };
  const writeMarker = (target: string, source: string | undefined, scopes: string[]) => fs.writeFileSync(path.join(target, MARKER), JSON.stringify({ source, scopes }) + '\n');
  const removeOwned = (target: string) => { if (owned(target)) fs.rmSync(target, { recursive: true, force: true }); };
  const ownedByProject = (target: string) => exists(target) && !owned(target);
  // The copy's own ignore file and ACP's marker are written by ACP. A skill
  // file of either name, in any letter case (one name on a Mac or Windows
  // disk), is left out so it can never replace them.
  const reserved = (file: string) => [RESERVED_IGNORE, MARKER].includes(file.split(path.sep)[0].toLowerCase());

  const wanted = new Set(skills.map(skill => skill.name));
  const planned: Array<{ skill: DesignSkill; targets: string[]; files: NonNullable<ReturnType<typeof readLinkedSkill>> }> = [];
  for (const skill of skills) {
    if (!skill.name || skill.name === '.' || skill.name === '..' || /[\/\\\r\n]/.test(skill.name)) throw new Error('Invalid skill name.');
    const targets = SKILL_FOLDERS.map(folder => path.join(worktree, folder, skill.name));
    // The project's own skill of the same name wins, in every folder, so
    // agents never see two different skills under one name.
    if (targets.some(ownedByProject)) {
      targets.forEach(target => { if (!ownedByProject(target)) removeOwned(target); });
      skipped.push(skill.name);
      continue;
    }
    // A project skill may be a link into the person's own folder (`acp import
    // --link`). Copying from its real path gives the worktree real files, so
    // an edit there never reaches the original.
    const source = fs.realpathSync(skill.dir ?? path.join(dir, skill.name));
    if (!hasRegularManifest(source)) {
      skipped.push(skill.name);
      continue;
    }
    const files = readLinkedSkill(source);
    if (!files) { targets.forEach(removeOwned); skipped.push(skill.name); continue; }
    planned.push({ skill, targets, files });
  }

  // One staging folder per skill folder for this call, hidden from Git before
  // anything is in it. Old copies are moved into it too, so a failure can put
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
  const swapped: Array<{ target: string; old?: string }> = [];
  let keepStaging = false;
  try {
    const built: Array<{ skill: DesignSkill; pairs: Array<{ target: string; copy: string }> }> = [];
    for (const { skill, targets, files } of planned) {
      safe();
      // Other callers that want this copy keep their claim on the new one.
      const scopes = [...new Set([...targets.filter(owned).flatMap(scopesOf), scope])];
      const pairs = targets.map(target => {
        const copy = path.join(stageIn(target), 'new', skill.name);
        fs.mkdirSync(copy, { recursive: true });
        // The marker goes in first, then the ignore file, before any of the
        // skill's files, so Git never sees one of them.
        writeMarker(copy, skill.repository, scopes);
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

    // Every copy is written; now they go in. A project skill that appeared
    // meanwhile still wins.
    safe();
    for (const { skill, pairs } of built) {
      if (pairs.some(({ target }) => ownedByProject(target))) { skipped.push(skill.name); continue; }
      for (const { target, copy } of pairs) {
        const entry: { target: string; old?: string } = { target };
        if (exists(target)) {
          entry.old = path.join(stageIn(target), 'old', skill.name);
          fs.mkdirSync(path.dirname(entry.old), { recursive: true });
          fs.renameSync(target, entry.old);
        }
        swapped.push(entry);
        fs.renameSync(copy, target);
      }
      attached.push(skill.name);
    }
  } catch (error) {
    // Put back what was swapped, newest first.
    for (const { target, old } of swapped.reverse()) {
      try {
        if (exists(target) && owned(target)) fs.rmSync(target, { recursive: true, force: true });
        if (old) fs.renameSync(old, target);
      } catch {
        // An earlier copy that cannot go back is kept rather than deleted.
        keepStaging = true;
      }
    }
    if (keepStaging) throw new Error(`${error instanceof Error ? error.message : error}; earlier skill copies are kept in ${[...staging.values()].join(', ')}`);
    throw error;
  } finally {
    if (!keepStaging) for (const folder of staging.values()) fs.rmSync(folder, { recursive: true, force: true });
  }

  // A worktree can be used again. A skill this caller attached for an earlier
  // run and not chosen now is withdrawn, last, so a failure above never
  // withdraws anything. Folders without ACP's marker are the project's.
  for (const folder of SKILL_FOLDERS) {
    const base = path.join(worktree, folder);
    let names: string[];
    try { names = fs.readdirSync(base); } catch { continue; }
    for (const name of names) {
      const target = path.join(base, name);
      if (wanted.has(name) || name.startsWith(STAGING_PREFIX) || !owned(target)) continue;
      const scopes = scopesOf(target);
      if (!scopes.includes(scope)) continue;
      const others = scopes.filter(item => item !== scope);
      if (others.length) { const data = JSON.parse(fs.readFileSync(path.join(target, MARKER), 'utf8')); writeMarker(target, data?.source, others); }
      else removeOwned(target);
    }
  }
  return { attached, skipped };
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
