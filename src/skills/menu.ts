// The entries the app's message box will list when the person types `/`:
// ACP's own words first, then the project's skills, imported ones included.
// Data only; how the menu looks is not decided here.

import { slashMenu } from '../cli/command.js';
import { loadProjectSkills } from '../design/skills.js';
import { loadRecord } from './import.js';

export interface SlashEntry {
  label: string;
  about: string;
  kind: 'command' | 'skill';
  /** For a skill: where it came from, such as `Claude Code, all projects (~/.claude/skills)`. */
  source?: string;
}

export function slashEntries(root: string): SlashEntry[] {
  const words: SlashEntry[] = slashMenu().map(entry => ({ ...entry, kind: 'command' }));
  const taken = new Set(words.map(entry => entry.label));
  const record = loadRecord(root);
  // A skill never hides one of ACP's words: `/memory` always means ACP's memory.
  const skills: SlashEntry[] = loadProjectSkills(root)
    .filter(skill => !taken.has(`/${skill.name}`))
    .map(skill => ({ label: `/${skill.name}`, about: skill.summary, kind: 'skill', source: record.skills[skill.name]?.from ?? 'this project' }));
  return [...words, ...skills];
}
