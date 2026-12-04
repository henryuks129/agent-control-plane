import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ModelRouter } from '../src/models/router.js';
import { ContextRouter } from '../src/context/router.js';
import { TaskPlanner, readyNodes, resumeStatus, validateGraph } from '../src/core/planner.js';
import { NvidiaClient } from '../src/models/nvidia.js';
import { parseReviewFindings } from '../src/reviews/llm.js';
import { resolveBudget } from '../src/agents/runtime.js';
import { deferredReviewFinding } from '../src/agents/orchestrator.js';
import { GitManager } from '../src/git/worktrees.js';
import { MediaService } from '../src/media/service.js';
import { ReviewEngine } from '../src/reviews/engine.js';
import { startUi } from '../src/cli/ui.js';
import { ProjectRegistry } from '../src/projects/profiles.js';
import { validateProjectSettings } from '../src/projects/settings.js';
import { checkOciDeployment } from '../src/deployment/oci.js';
import { decryptSecret, encryptSecret } from '../src/security/secrets.js';
import { GithubAuth, githubAuthConfig } from '../src/auth/github.js';

const exec=promisify(execFile);

test('GitHub auth is configuration-gated and encrypts credentials locally', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-github-auth-'));
  const encryptionKey=Buffer.alloc(32,7).toString('base64');
  const { Store }=await import('../src/storage/db.js'); const store=new Store(root);
  try {
    assert.equal(githubAuthConfig({}),undefined);
    assert.equal(decryptSecret(encryptSecret('token-value',encryptionKey),encryptionKey),'token-value');
    const auth=new GithubAuth(store,{clientId:'client-id',clientSecret:'client-secret',callbackUrl:'https://acp.example/auth/github/callback',encryptionKey});
    const authorization=auth.begin('/app'); const target=new URL(authorization);
    assert.equal(target.origin,'https://github.com'); assert.equal(target.searchParams.get('scope'),'read:user user:email');
    assert.ok(target.searchParams.get('state'));
    assert.throws(()=>auth.begin('https://untrusted.example'));
    store.saveGithubProject({sessionId:'session-1',repositoryId:'123',fullName:'owner/project',htmlUrl:'https://github.com/owner/project',defaultBranch:'main'});
    store.saveWorkspaceLibrary({id:'library-1',sessionId:'session-1',name:'Design system',kind:'design',sourceUrl:'https://www.figma.com/file/example'});
    assert.equal(store.githubProjects('session-1')[0]?.full_name,'owner/project');
    assert.equal(store.workspaceLibraries('session-1')[0]?.kind,'design');
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

const profiles=[
  {id:'fast',provider:'nvidia',model:'fast',capabilities:['coding','reasoning'],maxConcurrent:2,enabled:true,priority:20},
  {id:'heavy',provider:'nvidia',model:'heavy',capabilities:['coding','reasoning','planning'],maxConcurrent:1,enabled:true,priority:10},
  {id:'dead',provider:'nvidia',model:'dead',capabilities:['coding'],maxConcurrent:1,enabled:true,health:'unavailable' as const}
];

test('model routing is configurable, health-aware and deduplicates candidates',()=>{
  const router=new ModelRouter(profiles);
  const candidates=router.route({role:'builder',preferred:['fast'],fallback:['dead']});
  assert.equal(candidates[0].id,'fast');
  assert.ok(!candidates.some(x=>x.id==='dead'));
  assert.equal(new Set(candidates.map(x=>x.id)).size,candidates.length);
});

test('model routing prefers the profile dedicated to the requested role', () => {
  const router = new ModelRouter([
    { id: 'builder', provider: 'nvidia', model: 'builder-model', capabilities: ['coding', 'reasoning'], maxConcurrent: 1, enabled: true, priority: 10 },
    { id: 'researcher', provider: 'nvidia', model: 'research-model', capabilities: ['research', 'reasoning'], maxConcurrent: 1, enabled: true, priority: 20 },
    { id: 'reviewer', provider: 'nvidia', model: 'builder-model', capabilities: ['review', 'reasoning'], maxConcurrent: 1, enabled: true, priority: 10 }
  ]);
  assert.equal(router.route({ role: 'researcher' })[0].id, 'researcher');
  assert.equal(router.route({ role: 'reviewer' })[0].id, 'reviewer');
});

test('media routing selects only the requested image capability', () => {
  const router=new ModelRouter([
    {id:'chat',provider:'nvidia',model:'chat-model',capabilities:['coding'],maxConcurrent:1,enabled:true},
    {id:'image',provider:'nvidia',model:'image-model',capabilities:['text-to-image'],maxConcurrent:1,enabled:true,priority:10,media:{kind:'image',endpoint:'https://example.test/image'}}
  ]);
  assert.deepEqual(router.mediaCandidates('text-to-image').map(p=>p.id),['image']);
});

test('model cooldown survives a new router and expires safely', () => {
  const profile={id:'image',provider:'nvidia',model:'image-model',capabilities:['text-to-image'],maxConcurrent:1,enabled:true,media:{kind:'image' as const,endpoint:'https://example.test/image'}};
  let saved: {id:string;health:'unknown'|'healthy'|'degraded'|'unavailable';reason?:string;checkedAt:string;cooldownUntil?:string}|undefined;
  const router=new ModelRouter([profile],[],60000,state=>{saved=state;});
  router.markHealth('image','degraded','request timed out');
  assert.deepEqual(router.mediaCandidates('text-to-image'),[]);
  assert.ok(saved?.cooldownUntil);
  assert.deepEqual(new ModelRouter([profile],[saved!]).mediaCandidates('text-to-image'),[]);
  const expired={...saved!,cooldownUntil:new Date(Date.now()-1).toISOString()};
  assert.deepEqual(new ModelRouter([profile],[expired]).mediaCandidates('text-to-image').map(item=>item.id),['image']);
});

test('model health cooldown is stored locally for the next CLI run', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-model-health-'));
  const { Store }=await import('../src/storage/db.js');
  const store=new Store(root);
  try {
    store.saveModelHealth({id:'image',health:'degraded',reason:'request timed out',checkedAt:'2026-09-12T00:00:00.000Z',cooldownUntil:'2026-09-12T00:05:00.000Z'});
    assert.deepEqual(store.modelHealth(),[{id:'image',health:'degraded',reason:'request timed out',checkedAt:'2026-09-12T00:00:00.000Z',cooldownUntil:'2026-09-12T00:05:00.000Z'}]);
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('media routing can target a named image profile', () => {
  const router=new ModelRouter([
    {id:'fast-image',provider:'nvidia',model:'fast-image',capabilities:['text-to-image'],maxConcurrent:1,enabled:true,priority:10,media:{kind:'image',endpoint:'https://example.test/fast'}},
    {id:'quality-image',provider:'nvidia',model:'quality-image',capabilities:['text-to-image'],maxConcurrent:1,enabled:true,priority:20,media:{kind:'image',endpoint:'https://example.test/quality'}}
  ]);
  assert.equal(router.get('quality-image')?.media?.endpoint,'https://example.test/quality');
});

test('worktree preparation skips npm ci when dependencies are already present', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-worktree-'));
  const worktree=path.join(root,'worktree');
  fs.mkdirSync(path.join(worktree,'node_modules','typescript'),{recursive:true});
  try {
    const manager=new GitManager(root,path.join(root,'worktrees'));
    assert.equal(await manager.ensureDependencies(worktree),false);
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('worktree synchronization fast-forwards only a clean worktree behind main', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-git-'));
  const worktree=path.join(root,'task');
  const git=(args:string[],cwd=root)=>exec('git',args,{cwd});
  try {
    await git(['init','-b','main']);
    await git(['config','user.email','tests@example.test']);
    await git(['config','user.name','ACP tests']);
    fs.writeFileSync(path.join(root,'state.txt'),'one');
    await git(['add','state.txt']); await git(['commit','-m','initial']);
    await git(['worktree','add','-b','task',worktree,'main']);
    fs.writeFileSync(path.join(root,'state.txt'),'two');
    await git(['add','state.txt']); await git(['commit','-m','advance main']);
    const manager=new GitManager(root,path.join(root,'worktrees'));
    assert.equal(await manager.synchronize(worktree),true);
    assert.equal(fs.readFileSync(path.join(worktree,'state.txt'),'utf8'),'two');
    fs.writeFileSync(path.join(root,'state.txt'),'three');
    await git(['add','state.txt']); await git(['commit','-m','advance again']);
    fs.writeFileSync(path.join(worktree,'local.txt'),'preserve me');
    assert.equal(await manager.synchronize(worktree),false);
    assert.equal(fs.readFileSync(path.join(worktree,'state.txt'),'utf8'),'two');
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('patch validation requires a cleanly applicable patch within task scope', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-patch-'));
  const git=(args:string[])=>exec('git',args,{cwd:root});
  try {
    await git(['init','-b','main']); await git(['config','user.email','tests@example.test']); await git(['config','user.name','ACP tests']);
    fs.mkdirSync(path.join(root,'src')); fs.writeFileSync(path.join(root,'src','example.ts'),'old\n');
    await git(['add','.']); await git(['commit','-m','initial']);
    const patchPath=path.join(root,'change.patch');
    fs.writeFileSync(patchPath,'diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old\n+new\n');
    const manager=new GitManager(root,path.join(root,'worktrees'));
    assert.deepEqual(await manager.validatePatch(root,patchPath,['src/**']),{valid:true,files:['src/example.ts']});
    assert.equal((await manager.validatePatch(root,patchPath,['tests/**'])).valid,false);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('patch lifecycle persists validation and approval records', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-patch-state-'));
  const { Store }=await import('../src/storage/db.js');
  const store=new Store(root);
  try {
    store.savePatchLifecycle({artifactId:'TASK:patch',taskId:'TASK',worktree:'/tmp/task',status:'validated',validation:{valid:true,files:['src/example.ts']}});
    const validated=store.patchLifecycle('TASK:patch');
    assert.equal(validated?.status,'validated');
    store.savePatchLifecycle({...validated!,status:'approved',approvedAt:'2026-09-12T00:00:00.000Z'});
    assert.equal(store.patchLifecycle('TASK:patch')?.status,'approved');
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('project onboarding registers an existing Git checkout without changing remotes', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-project-'));
  const git=(args:string[])=>exec('git',args,{cwd:root});
  const { Store }=await import('../src/storage/db.js');
  const store=new Store(path.join(root,'acp-state'));
  try {
    await git(['init','-b','main']); await git(['config','user.email','tests@example.test']); await git(['config','user.name','ACP tests']);
    fs.writeFileSync(path.join(root,'README.md'),'project'); await git(['add','.']); await git(['commit','-m','initial']);
    const before=(await git(['remote'])).stdout;
    const registry=new ProjectRegistry(store);
    const first=await registry.onboard(root); const second=await registry.onboard(path.join(root,'.'));
    assert.equal(first.root,fs.realpathSync.native(root)); assert.equal(first.defaultBranch,'main'); assert.equal(first.id,second.id); assert.equal(registry.list().length,1);
    assert.equal((await git(['remote'])).stdout,before); assert.equal(JSON.stringify(first).includes('API_KEY'),false);
    await assert.rejects(registry.onboard(path.join(root,'missing')),/does not exist/);
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('project settings persist non-secret model preferences and reject credentials', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-settings-'));
  const { Store }=await import('../src/storage/db.js');
  const store=new Store(root);
  try {
    const settings=validateProjectSettings({version:1,profiles:{builder:{priority:5}},timeouts:{requestTimeoutMs:60000}},['builder']);
    store.saveProjectSettings('PROJECT-1',settings); assert.deepEqual(store.projectSettings('PROJECT-1'),settings);
    assert.throws(()=>validateProjectSettings({version:1,apiKey:'never-store-this'},['builder']),/must not contain secrets/);
    assert.throws(()=>validateProjectSettings({version:1,profiles:{unknown:{enabled:true}}},['builder']),/Unknown model profile/);
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('tenancy contracts scope projects, artifacts, audit records, usage, and queue jobs', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-tenancy-'));
  const { Store }=await import('../src/storage/db.js');
  const store=new Store(root);
  try {
    store.saveOrganization({id:'ORG-1',name:'Example organization',createdAt:'2026-09-13T00:00:00.000Z'});
    store.saveMembership({organizationId:'ORG-1',actorId:'ACTOR-1',role:'administrator',createdAt:'2026-09-13T00:00:00.000Z'});
    store.saveProject({id:'PROJECT-1',organizationId:'ORG-1',name:'Example',root:'/example',defaultBranch:'main',dataDir:'/example/.data',artifactsDir:'/example/.data/artifacts',createdAt:'2026-09-13T00:00:00.000Z',updatedAt:'2026-09-13T00:00:00.000Z'});
    store.upsertTask({id:'TASK-1',organizationId:'ORG-1',projectId:'PROJECT-1',title:'Scoped task',objective:'Test scope',type:'test',scope:{allowed:['src/**']},acceptance:[],review:{required:[]}});
    store.addArtifact({id:'TASK-1:report',taskId:'TASK-1',type:'report',path:'/example/.data/artifacts/report.md'});
    const artifact=store.artifacts('TASK-1')[0] as {organization_id:string;project_id:string};
    assert.equal(artifact.organization_id,'ORG-1'); assert.equal(artifact.project_id,'PROJECT-1');
    store.addAuditEvent({id:'AUDIT-1',organizationId:'ORG-1',projectId:'PROJECT-1',actorId:'ACTOR-1',action:'patch.approved',targetType:'patch',targetId:'TASK-1:patch',occurredAt:'2026-09-13T00:01:00.000Z'});
    store.addUsage({id:'USAGE-1',organizationId:'ORG-1',projectId:'PROJECT-1',taskId:'TASK-1',kind:'model_request',quantity:1,unit:'request',occurredAt:'2026-09-13T00:01:00.000Z'});
    store.saveQueueJob({id:'JOB-1',organizationId:'ORG-1',projectId:'PROJECT-1',taskId:'TASK-1',nodeId:'TASK-1-build',status:'queued',attempts:0,maxAttempts:3,createdAt:'2026-09-13T00:01:00.000Z',updatedAt:'2026-09-13T00:01:00.000Z'});
    assert.equal(store.memberships('ORG-1')[0].role,'administrator'); assert.equal(store.auditEvents('ORG-1','PROJECT-1').length,1); assert.equal(store.usage('ORG-1','PROJECT-1')[0].quantity,1); assert.equal(store.queueJob('JOB-1')?.status,'queued');
    assert.throws(()=>store.addUsage({id:'USAGE-2',organizationId:'ORG-1',projectId:'PROJECT-NOT-OWNED',kind:'worker_time',quantity:1,unit:'second',occurredAt:'2026-09-13T00:01:00.000Z'}),/Unknown project/);
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('OCI deployment profile accepts only complete non-secret references', () => {
  const incomplete=checkOciDeployment({});
  assert.equal(incomplete.ready,false); assert.ok(incomplete.missing.includes('OCI_REGION'));
  const valid={OCI_REGION:'eu-frankfurt-1',OCI_COMPARTMENT_ID:'ocid1.compartment.oc1..test',ACP_PUBLIC_BASE_URL:'https://acp.example.test',OCI_OBJECT_STORAGE_NAMESPACE:'namespace',ACP_ARTIFACT_BUCKET:'artifacts',ACP_DATABASE_SECRET_REF:'oci-vault://ocid1.vaultsecret.oc1..test',ACP_API_IMAGE:'registry.example.test/acp:0.6.2',ACP_UI_HOST:'0.0.0.0'};
  assert.equal(checkOciDeployment(valid).ready,true);
  assert.deepEqual(checkOciDeployment({...valid,ACP_DATABASE_SECRET_REF:'postgres://secret'}).errors,['ACP_DATABASE_SECRET_REF must be an oci-vault:// reference, not a database URL or password.']);
});

test('NVIDIA transport failures are retryable so the runtime can fail over', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('socket closed'); };
  try {
    await assert.rejects(
      new NvidiaClient('https://example.test/v1', 'test-key').chat('test-model', [{ role: 'user', content: 'test' }]),
      (error: Error & { retryable?: boolean }) => error.retryable === true && /transport error/i.test(error.message)
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NVIDIA requests time out instead of waiting indefinitely', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_input, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
  try {
    await assert.rejects(
      new NvidiaClient('https://example.test/v1', 'test-key', 5).chat('test-model', [{ role: 'user', content: 'test' }]),
      (error: Error & { retryable?: boolean }) => error.retryable === true && /timed out/i.test(error.message)
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NVIDIA image requests decode base64 output', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async()=>new Response(JSON.stringify({artifacts:[{base64:Buffer.from('image-bytes').toString('base64'),mime_type:'image/png',seed:7}]}),{status:200});
  try {
    const result=await new NvidiaClient('https://example.test/v1','test-key').image('https://example.test/image','a small test image');
    assert.equal(result.bytes.toString(),'image-bytes'); assert.equal(result.mimeType,'image/png'); assert.equal(result.seed,7);
  } finally { globalThis.fetch=originalFetch; }
});

test('media service stores generated images as local artifacts', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-media-'));
  const store=new (await import('../src/storage/db.js')).Store(path.join(root,'data'));
  const router=new ModelRouter([{id:'image',provider:'nvidia',model:'image-model',capabilities:['text-to-image'],maxConcurrent:1,enabled:true,media:{kind:'image',endpoint:'https://example.test/image'}}]);
  const client={image:async()=>({bytes:Buffer.from('image-bytes'),mimeType:'image/png',seed:42})};
  try {
    const media=new MediaService(router,client as any,store,path.join(root,'artifacts'),100);
    const result=await media.image('a test image');
    assert.equal(fs.readFileSync(result.path,'utf8'),'image-bytes');
    assert.equal(store.artifacts(result.jobId)[0].type,'media');
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('media service falls back to the next compatible image profile', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-media-fallback-'));
  const store=new (await import('../src/storage/db.js')).Store(path.join(root,'data'));
  const router=new ModelRouter([
    {id:'primary',provider:'nvidia',model:'primary-model',capabilities:['text-to-image'],maxConcurrent:1,enabled:true,priority:10,media:{kind:'image',endpoint:'https://example.test/primary'}},
    {id:'fallback',provider:'nvidia',model:'fallback-model',capabilities:['text-to-image'],maxConcurrent:1,enabled:true,priority:20,media:{kind:'image',endpoint:'https://example.test/fallback'}}
  ]);
  const client={image:async(endpoint:string)=>{if(endpoint.endsWith('primary'))throw Object.assign(new Error('primary unavailable'),{retryable:true});return {bytes:Buffer.from('fallback-image'),mimeType:'image/png'};}};
  try {
    const media=new MediaService(router,client as any,store,path.join(root,'artifacts'),100);
    const result=await media.image('a test image');
    assert.equal(result.profile,'fallback');
    assert.equal(router.get('primary')?.health,'degraded');
  } finally { store.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('reviewer parsing accepts JSON wrapped in model prose or a code fence', () => {
  const raw='Reasoning omitted.\n```json\n{"findings":[{"id":"R-1","category":"testing","severity":"low","source":"reviewer","evidence":"test","rationale":"coverage","recommendation":"add test"}]}\n```';
  assert.equal(parseReviewFindings(raw)?.[0].id, 'R-1');
});

test('runtime budgets use configured presets and preserve task and node overrides', () => {
  const budgets={medium:{maxTokens:100,maxRequests:2,maxDurationMinutes:3,maxAgents:1},high:{maxTokens:200,maxRequests:4,maxDurationMinutes:5,maxAgents:2}};
  const task={id:'TASK-BUDGET',title:'budget',objective:'budget',type:'test',scope:{allowed:['src/**']},acceptance:['works'],review:{required:[]},effort:'high' as const,budget:{maxRequests:3}};
  const node={id:'TASK-BUDGET-build',title:'build',objective:'build',role:'builder' as const,budget:{maxDurationMinutes:1}};
  assert.deepEqual(resolveBudget(budgets,task,node),{maxTokens:200,maxRequests:3,maxDurationMinutes:1,maxAgents:2});
});

test('runtime stops before a model call when request or duration budget is exhausted', async () => {
  const { AgentRuntime } = await import('../src/agents/runtime.js');
  const { Store } = await import('../src/storage/db.js');
  const { LearningLoop } = await import('../src/core/learning.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-runtime-'));
  const store = new Store(path.join(root, 'data'));
  const router = new ModelRouter([{id:'builder',provider:'nvidia',model:'builder-model',capabilities:['coding','reasoning'],maxConcurrent:1,enabled:true}]);
  let calls=0;
  const client={chat:async()=>{calls++;return {text:'ok',usage:{}};}};
  const runtime=new AgentRuntime(root,store,new ContextRouter(process.cwd()),router,client as any,new LearningLoop(store),1,path.join(root,'artifacts'),{medium:{maxTokens:100000,maxRequests:0,maxDurationMinutes:1,maxAgents:1}});
  const task={id:'TASK-LIMIT',title:'limit',objective:'limit',type:'test',scope:{allowed:['src/**']},acceptance:['works'],review:{required:[]},effort:'medium' as const};
  const node={id:'TASK-LIMIT-build',title:'build',objective:'build',role:'builder' as const};
  const result=await runtime.execute(task,node);
  assert.equal(result.ok,false);
  assert.match(result.summary,/Request budget exhausted/);
  assert.equal(calls,0);
  const durationRuntime=new AgentRuntime(root,store,new ContextRouter(process.cwd()),router,client as any,new LearningLoop(store),1,path.join(root,'duration-artifacts'),{medium:{maxTokens:100000,maxRequests:1,maxDurationMinutes:0,maxAgents:1}});
  const durationResult=await durationRuntime.execute(task,node);
  assert.equal(durationResult.ok,false);
  assert.match(durationResult.summary,/Duration budget exhausted/);
  assert.equal(calls,0);
  store.close();
  fs.rmSync(root,{recursive:true,force:true});
});

test('deferred reviews remain visible without being reported as a deterministic failure', () => {
  const finding=deferredReviewFinding(Object.assign(new Error('review timed out'),{retryable:true}));
  assert.equal(finding.id,'REVIEW-DEFERRED');
  assert.equal(finding.severity,'medium');
  assert.match(finding.recommendation,/review:llm/);
});

test('context router returns task-scoped context instead of whole repository',()=>{const router=new ContextRouter(process.cwd());const pack=router.build({id:'TASK-9999',title:'test',objective:'test',type:'test',scope:{allowed:['src/core/**']},acceptance:['works'],review:{required:[]}});assert.equal(pack.task.id,'TASK-9999');assert.ok(pack.docs.some(x=>x.path==='AGENTS.md'));assert.ok(pack.files.length<=20);assert.ok(pack.tokenEstimate>0)});

test('planner creates resumable dependency graph',()=>{const nodes=new TaskPlanner().plan({id:'TASK-0001',title:'x',objective:'x',type:'test',scope:{allowed:['src/**']},acceptance:['x'],review:{required:['reviewer']},effort:'high'});assert.equal(nodes.length,4);assert.deepEqual(readyNodes(nodes,new Map(nodes.map(n=>[n.id,'pending']))).map(n=>n.role),['researcher']);});

test('resume status skips completed graph nodes and exposes the next node',()=>{
  const nodes=new TaskPlanner().plan({id:'TASK-RESUME',title:'resume',objective:'resume',type:'test',scope:{allowed:['src/**']},acceptance:['x'],review:{required:[]},effort:'medium'});
  const status=resumeStatus(nodes,nodeId=>nodeId==='TASK-RESUME-research'?{task_id:'TASK-RESUME',node_id:nodeId,phase:'researcher',completed:[],current:'done',changed:[],tests:{status:'passed'},blockers:[],next_action:'Build'}:undefined);
  assert.equal(status.get('TASK-RESUME-research'),'passed');
  assert.deepEqual(readyNodes(nodes,status).map(node=>node.id),['TASK-RESUME-build']);
});

test('custom task graphs reject unknown dependencies and cycles',()=>{
  const node=(id:string,dependsOn?:string[])=>({id,title:id,objective:id,role:'test' as const,dependsOn});
  assert.throws(()=>validateGraph([node('build',['missing'])]),/unknown node/);
  assert.throws(()=>validateGraph([node('a',['b']),node('b',['a'])]),/dependency cycle/);
  assert.doesNotThrow(()=>validateGraph([node('research'),node('build',['research']),node('test',['build'])]));
});

test('external review adapter is opt-in and records command evidence', async () => {
  const disabled=await new ReviewEngine('').external(process.cwd());
  assert.equal(disabled.passed,true); assert.equal(disabled.evidence[0].tool,'coderabbit (disabled)');
  // Quoted: on Windows the path is C:\Program Files\nodejs\node.exe.
  const enabled=await new ReviewEngine('',true,`"${process.execPath}" -e "process.exit(0)"`).external(process.cwd());
  assert.equal(enabled.passed,true); assert.equal(enabled.evidence[0].ok,true);
});

test('local dashboard exposes patch approval endpoints when local binding is permitted', async () => {
  const calls:string[]=[];
  const acp={
    listTasks:()=>[{id:'TASK-UI',status:'checkpointed',updated_at:'now'}],store:{learning:()=>[]},
    taskProgress:()=>({taskId:'TASK-UI',completed:[],ready:['TASK-UI-build'],nodes:[]}),patches:()=>[{id:'PATCH-1'}],
    taskGraph:()=>({taskId:'TASK-UI',nodes:[{id:'TASK-UI-build',title:'Build',role:'builder',dependsOn:[],status:'ready'}]}),
    taskHistory:()=>({artifacts:[],findings:[],learning:[],upgrades:[]}),artifactPreview:()=>({previewType:'text',text:'safe preview'}),
    validatePatch:async()=>{calls.push('validate');return {valid:true};},approvePatch:()=>{calls.push('approve');return {status:'approved'};},applyPatch:async()=>{calls.push('apply');return {status:'applied'};}
  };
  const server=startUi(acp as any,0);
  const started=await new Promise<boolean>(resolve=>{server.once('listening',()=>resolve(true));server.once('error',()=>resolve(false));});
  if(!started) return;
  const address=server.address() as {port:number}; const base=`http://127.0.0.1:${address.port}`;
  try {
    // Every page path is the web app: built, it is web/dist/index.html; not
    // built yet, a page that says how to build it. Never the old pages.
    for (const page of ['/','/app','/threads/s-1']) {
      const root=await fetch(`${base}${page}`);
      assert.match(root.headers.get('content-type')??'',/text\/html; charset=utf-8/);
      const html=await root.text();
      // Built, the page is the app; not built, it says how to build it. Never one in place of the other.
      if (fs.existsSync(path.join(process.cwd(),'web','dist','index.html'))) assert.match(html,/<div id="root">/);
      else assert.match(html,/npm run web:build/);
      assert.doesNotMatch(html,/Decision brief|Control room/);
    }
    assert.equal((await fetch(`${base}/api/nothing-here`)).status,404,'an unknown API path is not answered with the page');
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(),{status:'ok'});
    assert.equal((await (await fetch(`${base}/api/tasks/TASK-UI/patches`)).json() as any[])[0].id,'PATCH-1');
    assert.equal((await (await fetch(`${base}/api/tasks/TASK-UI/graph`)).json() as any).nodes[0].status,'ready');
    assert.equal((await (await fetch(`${base}/api/tasks/TASK-UI/history`)).json() as any).artifacts.length,0);
    assert.equal((await (await fetch(`${base}/api/tasks/TASK-UI/patches/PATCH-1/validate`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).json() as any).valid,true);
    assert.deepEqual(calls,['validate']);
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});

test('learning and upgrade lifecycle rejects invalid transitions', async () => {
  const { Store } = await import('../src/storage/db.js');
  const { LearningLoop } = await import('../src/core/learning.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-learning-'));
  const store = new Store(dataDir);
  const loop = new LearningLoop(store);
  assert.throws(() => loop.humanApprove('TASK-0001', 999999), /does not exist/);
  const finding = {id:'DUP-1',category:'duplicate' as const,severity:'medium' as const,source:'reviewer' as const,evidence:'same helper exists twice',rationale:'Duplicate abstraction found.',recommendation:'Reuse the existing helper.'};
  store.addFinding('TASK-0001', finding);
  const candidates = loop.proposeUpgrade('TASK-0001', 1);
  assert.equal(candidates.length, 1);
  const id=candidates[0].id;
  assert.throws(() => loop.markUpgradeApplied(id), /Invalid upgrade transition/);
  loop.approveUpgrade(id);
  loop.markUpgradeValidated(id);
  loop.markUpgradeApplied(id);
  assert.equal(loop.upgrades('applied')[0].status, 'applied');
  loop.rollbackUpgrade(id);
  assert.equal(loop.upgrades('rolled_back')[0].status, 'rolled_back');
  store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
