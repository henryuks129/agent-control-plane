// Copies what the app needs from acp into desktop/acp/ (see src/core/stage.ts).
// Runs after `npm run build` in desktop/, which compiles stage.ts.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageAcp } from '../dist/core/stage.js';

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { web } = stageAcp(path.dirname(desktop), path.join(desktop, 'acp'));
if (web) console.log('Staged acp with the web app.');
// Until the web app is built, acp's server shows how to build it.
else console.warn('web/dist is missing: the app will show "The acp app is not built yet". Run `npm run web:build` first.');
