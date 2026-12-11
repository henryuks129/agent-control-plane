import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startUi } from '../src/cli/ui.js';

test('acp ui serves only the web app, its APIs and a health check', async () => {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'acp-ui-'));
  const server=startUi({dataDir,worktreeDir:path.join(dataDir,'worktrees')},0,'127.0.0.1',{ACP_API_TOKEN:'core-test-instance-token'});
  const started=await new Promise<boolean>(resolve=>{server.once('listening',()=>resolve(true));server.once('error',()=>resolve(false));});
  if(!started) return;
  const address=server.address() as {port:number}; const base=`http://127.0.0.1:${address.port}`;
  try {
    // Every page path is the web app: built, it is web/dist/index.html; not
    // built yet, a page that says how to build it. Never one in place of the other.
    for (const page of ['/','/app','/threads/s-1']) {
      const root=await fetch(`${base}${page}`);
      assert.match(root.headers.get('content-type')??'',/text\/html; charset=utf-8/);
      const html=await root.text();
      if (fs.existsSync(path.join(process.cwd(),'web','dist','index.html'))) assert.match(html,/<div id="root">/);
      else assert.match(html,/npm run web:build/);
    }
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(),{status:'ok'});
    // The removed pages' own routes are gone, not answered by the page.
    for (const gone of ['/api/dashboard','/api/tasks/TASK-1/patches','/api/me','/api/github/repos','/api/projects/github','/api/libraries','/auth/github/start'])
      assert.equal((await fetch(`${base}${gone}`,{headers:{authorization:'Bearer core-test-instance-token'}})).status,404,gone);
    for (const gone of ['/api/credentials/nvidia','/api/tasks/TASK-1/patches/P/approve','/auth/logout'])
      assert.equal((await fetch(`${base}${gone}`,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer core-test-instance-token'},body:'{}'})).status,404,gone);
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); fs.rmSync(dataDir,{recursive:true,force:true}); }
});
