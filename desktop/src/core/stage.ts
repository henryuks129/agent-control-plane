// What the packaged app carries of acp, copied into `out` (desktop/acp/),
// which electron-builder puts in the app's resources folder: acp's built
// CLI, the built web app, the design skills acp reads at run time, and
// package.json. acp has no runtime dependencies, so nothing from
// node_modules is copied. Source maps, type files and tests are left out.

import fs from 'node:fs';
import path from 'node:path';

export function stageAcp(repo: string, out: string): { web: boolean } {
  if (!fs.existsSync(path.join(repo, 'dist', 'src', 'cli', 'main.js'))) throw new Error('acp is not built: run `npm run build` in the repository first');
  // Every new thread reads the skill catalog (attachSkills), so an app
  // without it cannot start a thread.
  const skills = path.join(repo, 'design-library', 'skills');
  if (!fs.existsSync(path.join(skills, 'skills.json'))) throw new Error(`design-library/skills/skills.json is missing from ${repo}`);

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(path.join(repo, 'dist', 'src'), path.join(out, 'dist', 'src'), { recursive: true, filter: source => !source.endsWith('.map') && !source.endsWith('.d.ts') });
  fs.cpSync(skills, path.join(out, 'design-library', 'skills'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(out, 'package.json'));
  for (const file of ['LICENSE', 'README.md']) if (fs.existsSync(path.join(repo, file))) fs.copyFileSync(path.join(repo, file), path.join(out, file));

  const web = path.join(repo, 'web', 'dist');
  if (!fs.existsSync(path.join(web, 'index.html'))) return { web: false };
  fs.cpSync(web, path.join(out, 'web', 'dist'), { recursive: true });
  return { web: true };
}
