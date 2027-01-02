// Writes acp-update.json and its Ed25519 signature for a release's installers
// (ADR-0010, Updates). The release job runs it on the gathered files, the
// same bytes it uploads; the app checks the signature with the public key
// built into it.
//
//   ACP_UPDATE_SIGNING_KEY=<PEM> [ACP_UPDATE_NOTES=...] node update-manifest.mjs <folder> <version> <key id>
//
// The key comes only from the environment and is never printed or written.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [folder, version, keyId] = process.argv.slice(2);
if (!folder || !version || !keyId) throw new Error('Usage: node update-manifest.mjs <folder> <version> <key id>');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`${version} is not a version`);
const pem = process.env.ACP_UPDATE_SIGNING_KEY;
if (!pem) throw new Error('ACP_UPDATE_SIGNING_KEY is not set');
const key = createPrivateKey(pem);
if (key.asymmetricKeyType !== 'ed25519') throw new Error('ACP_UPDATE_SIGNING_KEY is not an Ed25519 key');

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

// The installers the app may download, under the release's fixed names.
const files = fs.readdirSync(folder).filter(name => /^acp-[a-z0-9-]+\.(zip|exe|AppImage|deb|dmg)$/.test(name)).sort()
  .map(name => ({ name, size: fs.statSync(path.join(folder, name)).size, sha256: sha256(path.join(folder, name)) }));
if (files.length === 0) throw new Error(`No installers in ${folder}`);
const notes = process.env.ACP_UPDATE_NOTES?.trim();
const bytes = Buffer.from(`${JSON.stringify({ version, key: keyId, ...(notes ? { notes } : {}), files }, null, 2)}\n`);
fs.writeFileSync(path.join(folder, 'acp-update.json'), bytes);
fs.writeFileSync(path.join(folder, 'acp-update.json.sig'), `${sign(null, bytes, key).toString('base64')}\n`);
console.log(`acp-update.json: ${version}, ${files.length} installers, signed with ${keyId}`);
