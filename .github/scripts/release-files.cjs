// The files of a desktop release: each installer the Desktop workflow built,
// under a fixed name without a version, and their SHA-256 checksums. Fixed
// names let the landing page link to the latest release without asking
// GitHub's API what is in it.
//
//   node .github/scripts/release-files.cjs <downloaded artifacts> <output folder>
//
// Every installer must be there exactly once; otherwise nothing is released.
'use strict';
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The artifact each installer arrives in, by the runner that built it.
// electron-builder spells the architecture differently for each format
// (amd64, x86_64, x64), so the runner is what says which build it is.
const FILES = [
  { artifact: 'acp-desktop-macOS-ARM64', ext: '.dmg', name: 'acp-mac-apple-silicon.dmg' },
  { artifact: 'acp-desktop-macOS-ARM64', ext: '.zip', name: 'acp-mac-apple-silicon.zip' },
  { artifact: 'acp-desktop-macOS-X64', ext: '.dmg', name: 'acp-mac-intel.dmg' },
  { artifact: 'acp-desktop-macOS-X64', ext: '.zip', name: 'acp-mac-intel.zip' },
  { artifact: 'acp-desktop-Windows-X64', ext: '.exe', name: 'acp-windows-x64.exe' },
  { artifact: 'acp-desktop-Windows-ARM64', ext: '.exe', name: 'acp-windows-arm64.exe' },
  { artifact: 'acp-desktop-Linux-X64', ext: '.AppImage', name: 'acp-linux-x64.AppImage' },
  { artifact: 'acp-desktop-Linux-X64', ext: '.deb', name: 'acp-linux-x64.deb' },
  { artifact: 'acp-desktop-Linux-ARM64', ext: '.AppImage', name: 'acp-linux-arm64.AppImage' },
  { artifact: 'acp-desktop-Linux-ARM64', ext: '.deb', name: 'acp-linux-arm64.deb' },
];
const CHECKSUMS = 'SHA256SUMS.txt';

/** Hashed in pieces: an installer is over 100 MB. */
function sha256(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const piece = Buffer.alloc(1024 * 1024);
    for (let read; (read = fs.readSync(fd, piece)) > 0;) hash.update(piece.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/** Copies the installers from `from` to `to` under their release names, writes the checksums, and returns the names. */
function collect(from, to) {
  const found = FILES.map(({ artifact, ext, name }) => {
    const folder = path.join(from, artifact);
    const matches = fs.existsSync(folder) ? fs.readdirSync(folder).filter(file => file.endsWith(ext)) : [];
    if (matches.length !== 1) throw new Error(`${name}: expected one ${ext} file in ${artifact}, found ${matches.length}`);
    return { source: path.join(folder, matches[0]), name };
  });
  fs.mkdirSync(to, { recursive: true });
  const sums = found.map(({ source, name }) => {
    fs.copyFileSync(source, path.join(to, name));
    return `${sha256(path.join(to, name))}  ${name}\n`;
  });
  fs.writeFileSync(path.join(to, CHECKSUMS), sums.join(''));
  return found.map(({ name }) => name);
}

module.exports = { FILES, CHECKSUMS, collect };

if (require.main === module) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) { console.error('Usage: release-files.cjs <downloaded artifacts> <output folder>'); process.exit(2); }
  for (const name of collect(from, to)) console.log(name);
}
