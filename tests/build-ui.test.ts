import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('the standard source build produces the UI served by acp start',()=>{
 const pkg=JSON.parse(fs.readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
 assert.match(pkg.scripts.build,/npm run web:build/);
 const docker=fs.readFileSync(new URL('../../Dockerfile',import.meta.url),'utf8');
 assert.ok(docker.indexOf('COPY web ./web')<docker.indexOf('RUN npm run build'),'the production build must have web sources before compiling');
});
