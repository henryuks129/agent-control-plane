// The release-exposure check for a built app (src/core/release.ts): its
// Electron fuses, read from the binary, and every file it ships, in the
// archive and beside it. Fails on anything that must not be released.
//
//   node scripts/check-release.mjs [path/to/unpacked/app/folder]
//
// With no path, it checks the unpacked app electron-builder left in release/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asarEntries, exposureProblems, fuseProblems, readFuseWires } from '../dist/core/release.js';

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const release = path.join(desktop, 'release');

/** The unpacked app's resources folder and the binary that holds the fuses. */
function locate(folder) {
  const mac = fs.readdirSync(folder).find(name => name.endsWith('.app'));
  if (mac) {
    const contents = path.join(folder, mac, 'Contents');
    return { resources: path.join(contents, 'Resources'), fuses: path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Electron Framework'), plist: path.join(contents, 'Info.plist') };
  }
  const binary = ['acp.exe', 'acp'].map(name => path.join(folder, name)).find(file => fs.existsSync(file));
  if (!binary) return undefined;
  return { resources: path.join(folder, 'resources'), fuses: binary };
}

function unpackedApps() {
  if (process.argv[2]) return [process.argv[2]];
  return (fs.existsSync(release) ? fs.readdirSync(release) : []).map(name => path.join(release, name)).filter(folder => fs.statSync(folder).isDirectory() && locate(folder));
}

function filesUnder(root, prefix) {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const name = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(full, name));
    else if (entry.isFile()) out.push({ path: name, data: fs.readFileSync(full) });
    else out.push({ path: name, data: Buffer.alloc(0) });
  }
  return out;
}

const apps = unpackedApps();
if (!apps.length) { console.error(`No unpacked app in ${release}`); process.exit(1); }
let failed = false;
for (const folder of apps) {
  const where = locate(folder);
  if (!where) { console.error(`${folder}: not an unpacked app`); failed = true; continue; }
  const problems = fuseProblems(readFuseWires(fs.readFileSync(where.fuses)));
  const archive = path.join(where.resources, 'app.asar');
  if (!fs.existsSync(archive)) problems.push('app.asar is missing: the app must load from its checked archive');
  const files = [
    ...(fs.existsSync(archive) ? asarEntries(fs.readFileSync(archive)).map(entry => ({ ...entry, path: `app.asar/${entry.path}` })) : []),
    ...filesUnder(where.resources, '').map(entry => ({ ...entry, path: entry.path.slice(1) })).filter(entry => entry.path !== 'app.asar'),
  ];
  problems.push(...exposureProblems(files));
  // The archive check needs the archive's hash in the app; on macOS it is in Info.plist.
  if (where.plist && !fs.readFileSync(where.plist, 'utf8').includes('ElectronAsarIntegrity')) problems.push('Info.plist has no ElectronAsarIntegrity: the archive would not be checked');
  // Electron's own icon is what a build gets with neither desktop/build/icon.icns
  // nor desktop/build/icon.png (electron-builder makes the .icns from the PNG).
  if (where.plist && fs.readFileSync(where.plist, 'utf8').includes('electron.icns')) problems.push('Info.plist names electron.icns: the app would show Electron\'s icon, not acp\'s');
  if (problems.length) {
    failed = true;
    console.error(`Release check failed for ${folder}:`);
    for (const problem of problems) console.error(`  - ${problem}`);
  } else {
    console.log(`Release check passed for ${folder}: fuses as required, ${files.length} files with nothing that must not ship.`);
  }
}
process.exit(failed ? 1 : 0);
