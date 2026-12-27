// Makes the update signing key (docs/guides/updates.md). The private key is
// written only to the file named, readable by its owner alone; the public
// key, which goes into the app, is printed.
//
//   node desktop/scripts/update-key.mjs <file>
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';

const file = process.argv[2];
if (!file) throw new Error('Usage: node update-key.mjs <file for the private key>');
const { privateKey } = generateKeyPairSync('ed25519');
// wx: never replaces a key that is already there.
fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
console.log(`Private key written to ${file}. Keep it offline; never commit or share it.`);
console.log(`Public key, for desktop/src/core/update/keys.ts: ${publicKey}`);
