// Copies what the app needs from acp into desktop/acp/, which
// electron-builder puts in the app's resources folder: acp's built CLI,
// the built web app and package.json. acp has no runtime dependencies, so
// nothing from node_modules is copied.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repo = path.dirname(desktop);
const out = path.join(desktop, 'acp');

const cli = path.join(repo, 'dist', 'src', 'cli', 'main.js');
if (!fs.existsSync(cli)) throw new Error('acp is not built: run `npm run build` in the repository first');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.cpSync(path.join(repo, 'dist', 'src'), path.join(out, 'dist', 'src'), { recursive: true, filter: source => !source.endsWith('.map') && !source.endsWith('.d.ts') });
fs.copyFileSync(path.join(repo, 'package.json'), path.join(out, 'package.json'));
for (const file of ['LICENSE', 'README.md']) if (fs.existsSync(path.join(repo, file))) fs.copyFileSync(path.join(repo, file), path.join(out, file));

const web = path.join(repo, 'web', 'dist');
if (fs.existsSync(path.join(web, 'index.html'))) {
  fs.cpSync(web, path.join(out, 'web', 'dist'), { recursive: true });
  console.log('Staged acp with the web app.');
} else {
  // Until the web app is built, acp's server shows how to build it.
  console.warn('web/dist is missing: the app will show "The acp app is not built yet". Run `npm run web:build` first.');
}
