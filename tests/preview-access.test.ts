import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serveWeb } from '../src/app/static.js';

test('an absent preview never falls back to the live app entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'acp-preview-route-'));
  fs.writeFileSync(path.join(dir,'index.html'),'live app');
  const reply = {status:0,body:'',headers:{} as Record<string,string>,setHeader(name:string,value:string){this.headers[name.toLowerCase()]=value;},writeHead(status:number,headers:Record<string,string>){this.status=status;Object.assign(this.headers,headers);},end(body=''){this.body=body;}};
  try {
    assert.equal(serveWeb({method:'GET'} as any,reply as any,new URL('http://localhost/preview/'),dir),true);
    assert.equal(reply.status,503);
    assert.doesNotMatch(reply.body,/live app/);
    assert.match(reply.body,/preview/i);
    assert.equal(reply.headers['cache-control'],'no-store');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('the preview has its own static root and redirects its bare directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'acp-preview-route-'));
  const reply = {status:0,headers:{} as Record<string,string>,setHeader(name:string,value:string){this.headers[name.toLowerCase()]=value;},writeHead(status:number,headers:Record<string,string>){this.status=status;Object.assign(this.headers,headers);},end(){}};
  try {
    fs.mkdirSync(path.join(dir,'preview','assets'),{recursive:true});
    fs.writeFileSync(path.join(dir,'preview','index.html'),'sample preview');
    fs.writeFileSync(path.join(dir,'preview','assets','sample.js'),'sample asset');
    serveWeb({method:'HEAD'} as any,reply as any,new URL('http://localhost/preview'),dir);
    assert.equal(reply.status,308);
    assert.equal(reply.headers.location,'/preview/');
    serveWeb({method:'HEAD'} as any,reply as any,new URL('http://localhost/preview/assets/sample.js'),dir);
    assert.equal(reply.status,200);
    assert.match(reply.headers['content-security-policy'],/worker-src 'none'/);
    assert.match(reply.headers['content-type'],/javascript/);
    assert.equal(reply.headers['cache-control'],'public, max-age=31536000, immutable');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
