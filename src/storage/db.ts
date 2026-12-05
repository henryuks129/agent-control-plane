import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import type { AgentRun, Artifact, AuditEvent, Checkpoint, LearningIteration, Membership, ModelHealth, Organization, ProjectProfile, ProjectSettings, QueueJob, ReviewFinding, Task, UpgradeIteration, UpgradeStatus, UsageRecord } from '../core/types.js';
import type { ArtifactStore, QueueStore, TenancyStore, UsageStore } from './contracts.js';

export interface StoredModelHealth { id:string; health:ModelHealth; reason?:string; checkedAt:string; cooldownUntil?:string }
export type PatchStatus='validated'|'approved'|'applied'|'rejected';
export interface PatchLifecycle { artifactId:string; taskId:string; worktree:string; status:PatchStatus; validation?:unknown; approvedAt?:string; appliedAt?:string; }

export const LOCAL_ORGANIZATION_ID='ORG-LOCAL';

export class Store implements ArtifactStore, TenancyStore, UsageStore, QueueStore {
  private db: DatabaseSync;
  /** Windows will not delete the data folder while the database file is open. */
  close() { this.db.close(); }
  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY,status TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoints (id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,node_id TEXT,payload TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_task ON checkpoints(task_id,id DESC);
      CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY AUTOINCREMENT,source TEXT NOT NULL,payload TEXT NOT NULL,approved INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY,task_id TEXT NOT NULL,type TEXT NOT NULL,path TEXT NOT NULL,metadata TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY,task_id TEXT NOT NULL,node_id TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS review_findings (id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS learning_iterations (id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,source TEXT NOT NULL,summary TEXT NOT NULL,candidate_rule TEXT,approved INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS upgrade_iterations (id INTEGER PRIMARY KEY AUTOINCREMENT,parent_id INTEGER,source TEXT NOT NULL,target TEXT NOT NULL,hypothesis TEXT NOT NULL,change_text TEXT NOT NULL,evidence TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,validated_at TEXT);
      CREATE INDEX IF NOT EXISTS idx_upgrade_status ON upgrade_iterations(status,id DESC);
      CREATE TABLE IF NOT EXISTS model_health (id TEXT PRIMARY KEY,health TEXT NOT NULL,reason TEXT,checked_at TEXT NOT NULL,cooldown_until TEXT);
      CREATE TABLE IF NOT EXISTS patch_lifecycle (artifact_id TEXT PRIMARY KEY,task_id TEXT NOT NULL,worktree TEXT NOT NULL,status TEXT NOT NULL,validation TEXT,approved_at TEXT,applied_at TEXT);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY,name TEXT NOT NULL,root TEXT NOT NULL UNIQUE,default_branch TEXT NOT NULL,data_dir TEXT NOT NULL,artifacts_dir TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_settings (project_id TEXT PRIMARY KEY,payload TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memberships (organization_id TEXT NOT NULL,actor_id TEXT NOT NULL,role TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(organization_id,actor_id));
      CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,project_id TEXT,actor_id TEXT NOT NULL,action TEXT NOT NULL,target_type TEXT NOT NULL,target_id TEXT NOT NULL,occurred_at TEXT NOT NULL,metadata TEXT);
      CREATE INDEX IF NOT EXISTS idx_audit_scope ON audit_events(organization_id,project_id,occurred_at DESC);
      CREATE TABLE IF NOT EXISTS usage_records (id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,project_id TEXT,task_id TEXT,node_id TEXT,kind TEXT NOT NULL,quantity REAL NOT NULL,unit TEXT NOT NULL,occurred_at TEXT NOT NULL,metadata TEXT);
      CREATE INDEX IF NOT EXISTS idx_usage_scope ON usage_records(organization_id,project_id,occurred_at DESC);
      CREATE TABLE IF NOT EXISTS queue_jobs (id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,project_id TEXT,task_id TEXT NOT NULL,node_id TEXT NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL,max_attempts INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY,return_to TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS oauth_states_expires ON oauth_states(expires_at);
      CREATE TABLE IF NOT EXISTS user_sessions (id TEXT PRIMARY KEY,provider TEXT NOT NULL,provider_user_id TEXT NOT NULL,login TEXT NOT NULL,email TEXT,access_token_ciphertext TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS user_credentials (session_id TEXT NOT NULL,provider TEXT NOT NULL,secret_ciphertext TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(session_id,provider));
      CREATE TABLE IF NOT EXISTS github_projects (session_id TEXT NOT NULL,repository_id TEXT NOT NULL,full_name TEXT NOT NULL,html_url TEXT NOT NULL,default_branch TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(session_id,repository_id));
      CREATE TABLE IF NOT EXISTS workspace_libraries (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,source_url TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_workspace_libraries_session ON workspace_libraries(session_id,created_at DESC);
    `);
    this.ensureColumn('projects','organization_id',`TEXT NOT NULL DEFAULT '${LOCAL_ORGANIZATION_ID}'`);
    this.ensureColumn('artifacts','organization_id',`TEXT NOT NULL DEFAULT '${LOCAL_ORGANIZATION_ID}'`);
    this.ensureColumn('artifacts','project_id','TEXT');
    this.db.prepare('INSERT OR IGNORE INTO organizations(id,name,created_at) VALUES(?,?,?)').run(LOCAL_ORGANIZATION_ID,'Local workspace',new Date().toISOString());
  }
  private ensureColumn(table:string,column:string,definition:string) { try { this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`); } catch(error) { if(!String(error).includes('duplicate column name')) throw error; } }
  saveOAuthState(state:{state:string;returnTo:string;expiresAt:string;createdAt:string}) { this.db.prepare('DELETE FROM oauth_states WHERE expires_at<=?').run(new Date().toISOString()); this.db.prepare('INSERT OR REPLACE INTO oauth_states(state,return_to,expires_at,created_at) VALUES(?,?,?,?)').run(state.state,state.returnTo,state.expiresAt,state.createdAt); }
  /**
   * A random id made once per database. Containers all keep their data at
   * the same path on separate volumes, so the path cannot tell two ACPs
   * apart; the database they use can.
   */
  instanceId() { const row=this.db.prepare("SELECT value FROM meta WHERE key='instance_id'").get() as {value:string}|undefined; if(row) return row.value; const id=randomBytes(8).toString('hex'); this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('instance_id',?)").run(id); return (this.db.prepare("SELECT value FROM meta WHERE key='instance_id'").get() as {value:string}).value; }
  oauthStatePending(value:string) { const row=this.db.prepare('SELECT expires_at FROM oauth_states WHERE state=?').get(value) as {expires_at:string}|undefined; return Boolean(row && Date.parse(row.expires_at)>Date.now()); }
  /**
   * Sign-ins still waiting for their callback. Abandoned ones are deleted
   * here, so a start never reads the history of every sign-in ever begun.
   * Expiry times are ISO strings in UTC, so they compare as text.
   */
  pendingOAuthStates() { const now=new Date().toISOString(); this.db.prepare('DELETE FROM oauth_states WHERE expires_at<=?').run(now); return (this.db.prepare('SELECT state FROM oauth_states WHERE expires_at>?').all(now) as Array<{state:string}>).map(row=>row.state); }
  pendingOAuthCount() { return (this.db.prepare('SELECT COUNT(*) AS n FROM oauth_states WHERE expires_at>?').get(new Date().toISOString()) as {n:number}).n; }
  consumeOAuthState(value:string) { const row=this.db.prepare('SELECT * FROM oauth_states WHERE state=?').get(value) as {state:string;return_to:string;expires_at:string;created_at:string}|undefined; this.db.prepare('DELETE FROM oauth_states WHERE state=?').run(value); if(!row || Date.parse(row.expires_at)<=Date.now()) return undefined; return {state:row.state,returnTo:row.return_to,expiresAt:row.expires_at,createdAt:row.created_at}; }
  saveUserSession(session:{id:string;provider:'github';providerUserId:string;login:string;email?:string;accessTokenCiphertext:string;expiresAt:string;createdAt:string}) { this.db.prepare('INSERT OR REPLACE INTO user_sessions(id,provider,provider_user_id,login,email,access_token_ciphertext,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)').run(session.id,session.provider,session.providerUserId,session.login,session.email??null,session.accessTokenCiphertext,session.expiresAt,session.createdAt); }
  userSession(id:string) { const row=this.db.prepare('SELECT * FROM user_sessions WHERE id=?').get(id) as any; if(!row || Date.parse(row.expires_at)<=Date.now()) { if(row) this.db.prepare('DELETE FROM user_sessions WHERE id=?').run(id); return undefined; } return {id:row.id,provider:row.provider as 'github',providerUserId:row.provider_user_id,login:row.login,email:row.email??undefined,accessTokenCiphertext:row.access_token_ciphertext,expiresAt:row.expires_at,createdAt:row.created_at}; }
  deleteUserSession(id:string) { this.db.prepare('DELETE FROM user_credentials WHERE session_id=?').run(id); this.db.prepare('DELETE FROM github_projects WHERE session_id=?').run(id); this.db.prepare('DELETE FROM workspace_libraries WHERE session_id=?').run(id); this.db.prepare('DELETE FROM user_sessions WHERE id=?').run(id); }
  saveUserCredential(sessionId:string,provider:string,secretCiphertext:string) { const now=new Date().toISOString(); this.db.prepare('INSERT INTO user_credentials(session_id,provider,secret_ciphertext,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(session_id,provider) DO UPDATE SET secret_ciphertext=excluded.secret_ciphertext,updated_at=excluded.updated_at').run(sessionId,provider,secretCiphertext,now,now); }
  userCredential(sessionId:string,provider:string) { return this.db.prepare('SELECT secret_ciphertext FROM user_credentials WHERE session_id=? AND provider=?').get(sessionId,provider) as {secret_ciphertext:string}|undefined; }
  saveGithubProject(project:{sessionId:string;repositoryId:string;fullName:string;htmlUrl:string;defaultBranch:string}) { this.db.prepare('INSERT OR REPLACE INTO github_projects(session_id,repository_id,full_name,html_url,default_branch,created_at) VALUES(?,?,?,?,?,?)').run(project.sessionId,project.repositoryId,project.fullName,project.htmlUrl,project.defaultBranch,new Date().toISOString()); }
  githubProjects(sessionId:string) { return this.db.prepare('SELECT repository_id,full_name,html_url,default_branch,created_at FROM github_projects WHERE session_id=? ORDER BY created_at DESC').all(sessionId) as Array<{repository_id:string;full_name:string;html_url:string;default_branch:string;created_at:string}>; }
  saveWorkspaceLibrary(library:{id:string;sessionId:string;name:string;kind:'frontend'|'design';sourceUrl:string}) { this.db.prepare('INSERT INTO workspace_libraries(id,session_id,name,kind,source_url,created_at) VALUES(?,?,?,?,?,?)').run(library.id,library.sessionId,library.name,library.kind,library.sourceUrl,new Date().toISOString()); }
  workspaceLibraries(sessionId:string) { return this.db.prepare('SELECT id,name,kind,source_url,created_at FROM workspace_libraries WHERE session_id=? ORDER BY created_at DESC').all(sessionId) as Array<{id:string;name:string;kind:'frontend'|'design';source_url:string;created_at:string}>; }
  upsertTask(task: Task, status = 'queued') { const now = new Date().toISOString(); this.db.prepare(`INSERT INTO tasks(id,status,payload,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload,updated_at=excluded.updated_at`).run(task.id,status,JSON.stringify(task),now,now); }
  getTask(id: string): { task: Task; status: string } | undefined { const row = this.db.prepare('SELECT status,payload FROM tasks WHERE id=?').get(id) as {status:string;payload:string}|undefined; return row ? {task:JSON.parse(row.payload),status:row.status}:undefined; }
  listTasks() { return this.db.prepare('SELECT id,status,payload,updated_at FROM tasks ORDER BY updated_at DESC').all() as Array<{id:string;status:string;payload:string;updated_at:string}>; }
  project(id:string):ProjectProfile|undefined { const row=this.db.prepare('SELECT * FROM projects WHERE id=?').get(id) as any; return row?this.projectRow(row):undefined; }
  projectByRoot(root:string):ProjectProfile|undefined { const row=this.db.prepare('SELECT * FROM projects WHERE root=?').get(root) as any; return row?this.projectRow(row):undefined; }
  projects():ProjectProfile[] { return (this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as any[]).map(row=>this.projectRow(row)); }
  saveProject(profile:ProjectProfile) { if(!this.organization(profile.organizationId)) throw new Error(`Unknown organization ${profile.organizationId}`); this.db.prepare('INSERT INTO projects(id,organization_id,name,root,default_branch,data_dir,artifacts_dir,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(root) DO UPDATE SET organization_id=excluded.organization_id,name=excluded.name,default_branch=excluded.default_branch,data_dir=excluded.data_dir,artifacts_dir=excluded.artifacts_dir,updated_at=excluded.updated_at').run(profile.id,profile.organizationId,profile.name,profile.root,profile.defaultBranch,profile.dataDir,profile.artifactsDir,profile.createdAt,profile.updatedAt); }
  projectSettings(projectId:string):ProjectSettings { const row=this.db.prepare('SELECT payload FROM project_settings WHERE project_id=?').get(projectId) as {payload:string}|undefined; return row?JSON.parse(row.payload) as ProjectSettings:{version:1}; }
  saveProjectSettings(projectId:string,settings:ProjectSettings) { this.db.prepare('INSERT INTO project_settings(project_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(projectId,JSON.stringify(settings),new Date().toISOString()); }
  private projectRow(row:any):ProjectProfile { return {id:row.id,organizationId:row.organization_id??LOCAL_ORGANIZATION_ID,name:row.name,root:row.root,defaultBranch:row.default_branch,dataDir:row.data_dir,artifactsDir:row.artifacts_dir,createdAt:row.created_at,updatedAt:row.updated_at}; }
  setStatus(id: string,status: string) { this.db.prepare('UPDATE tasks SET status=?,updated_at=? WHERE id=?').run(status,new Date().toISOString(),id); }
  addCheckpoint(cp: Checkpoint) { this.db.prepare('INSERT INTO checkpoints(task_id,node_id,payload,created_at) VALUES(?,?,?,?)').run(cp.task_id,cp.node_id??null,JSON.stringify(cp),new Date().toISOString()); }
  latestCheckpoint(taskId: string,nodeId?: string): Checkpoint|undefined { const row = nodeId ? this.db.prepare('SELECT payload FROM checkpoints WHERE task_id=? AND node_id=? ORDER BY id DESC LIMIT 1').get(taskId,nodeId) : this.db.prepare('SELECT payload FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 1').get(taskId); return row ? JSON.parse((row as {payload:string}).payload):undefined; }
  addLesson(source:string,payload:unknown) { this.db.prepare('INSERT INTO lessons(source,payload,created_at) VALUES(?,?,?)').run(source,JSON.stringify(payload),new Date().toISOString()); }
  addArtifact(a:Artifact) { const scope=this.taskScope(a.taskId); const organizationId=a.organizationId??scope.organizationId; const projectId=a.projectId??scope.projectId; this.assertScope(organizationId,projectId); this.db.prepare('INSERT OR REPLACE INTO artifacts(id,task_id,organization_id,project_id,type,path,metadata,created_at) VALUES(?,?,?,?,?,?,?,?)').run(a.id,a.taskId,organizationId,projectId??null,a.type,a.path,JSON.stringify(a.metadata??{}),new Date().toISOString()); }
  artifacts(taskId:string) { return this.db.prepare('SELECT * FROM artifacts WHERE task_id=? ORDER BY created_at DESC').all(taskId); }
  organization(id:string):Organization|undefined { const row=this.db.prepare('SELECT * FROM organizations WHERE id=?').get(id) as any; return row?{id:row.id,name:row.name,createdAt:row.created_at}:undefined; }
  organizations():Organization[] { return (this.db.prepare('SELECT * FROM organizations ORDER BY created_at').all() as any[]).map(row=>({id:row.id,name:row.name,createdAt:row.created_at})); }
  saveOrganization(organization:Organization) { this.db.prepare('INSERT INTO organizations(id,name,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name').run(organization.id,organization.name,organization.createdAt); }
  saveMembership(membership:Membership) { if(!this.organization(membership.organizationId)) throw new Error(`Unknown organization ${membership.organizationId}`); this.db.prepare('INSERT INTO memberships(organization_id,actor_id,role,created_at) VALUES(?,?,?,?) ON CONFLICT(organization_id,actor_id) DO UPDATE SET role=excluded.role').run(membership.organizationId,membership.actorId,membership.role,membership.createdAt); }
  memberships(organizationId:string):Membership[] { return (this.db.prepare('SELECT * FROM memberships WHERE organization_id=? ORDER BY actor_id').all(organizationId) as any[]).map(row=>({organizationId:row.organization_id,actorId:row.actor_id,role:row.role,createdAt:row.created_at})); }
  taskScope(taskId:string) { const task=this.getTask(taskId)?.task; const project=task?.projectId?this.project(task.projectId):undefined; const organizationId=task?.organizationId??project?.organizationId??LOCAL_ORGANIZATION_ID; return {organizationId,projectId:task?.projectId}; }
  assertScope(organizationId:string,projectId?:string) { if(!this.organization(organizationId)) throw new Error(`Unknown organization ${organizationId}`); if(projectId) { const project=this.project(projectId); if(!project) throw new Error(`Unknown project ${projectId}`); if(project.organizationId!==organizationId) throw new Error(`Project ${projectId} does not belong to organization ${organizationId}`); } }
  addAuditEvent(event:AuditEvent) { this.assertScope(event.organizationId,event.projectId); this.db.prepare('INSERT INTO audit_events(id,organization_id,project_id,actor_id,action,target_type,target_id,occurred_at,metadata) VALUES(?,?,?,?,?,?,?,?,?)').run(event.id,event.organizationId,event.projectId??null,event.actorId,event.action,event.targetType,event.targetId,event.occurredAt,JSON.stringify(event.metadata??{})); }
  auditEvents(organizationId:string,projectId?:string):AuditEvent[] { const rows=(projectId?this.db.prepare('SELECT * FROM audit_events WHERE organization_id=? AND project_id=? ORDER BY occurred_at DESC').all(organizationId,projectId):this.db.prepare('SELECT * FROM audit_events WHERE organization_id=? ORDER BY occurred_at DESC').all(organizationId)) as any[]; return rows.map(row=>({id:row.id,organizationId:row.organization_id,projectId:row.project_id??undefined,actorId:row.actor_id,action:row.action,targetType:row.target_type,targetId:row.target_id,occurredAt:row.occurred_at,metadata:JSON.parse(row.metadata??'{}')})); }
  addUsage(record:UsageRecord) { this.assertScope(record.organizationId,record.projectId); this.db.prepare('INSERT INTO usage_records(id,organization_id,project_id,task_id,node_id,kind,quantity,unit,occurred_at,metadata) VALUES(?,?,?,?,?,?,?,?,?,?)').run(record.id,record.organizationId,record.projectId??null,record.taskId??null,record.nodeId??null,record.kind,record.quantity,record.unit,record.occurredAt,JSON.stringify(record.metadata??{})); }
  usage(organizationId:string,projectId?:string):UsageRecord[] { const rows=(projectId?this.db.prepare('SELECT * FROM usage_records WHERE organization_id=? AND project_id=? ORDER BY occurred_at DESC').all(organizationId,projectId):this.db.prepare('SELECT * FROM usage_records WHERE organization_id=? ORDER BY occurred_at DESC').all(organizationId)) as any[]; return rows.map(row=>({id:row.id,organizationId:row.organization_id,projectId:row.project_id??undefined,taskId:row.task_id??undefined,nodeId:row.node_id??undefined,kind:row.kind,quantity:row.quantity,unit:row.unit,occurredAt:row.occurred_at,metadata:JSON.parse(row.metadata??'{}')})); }
  saveQueueJob(job:QueueJob) { this.assertScope(job.organizationId,job.projectId); this.db.prepare('INSERT INTO queue_jobs(id,organization_id,project_id,task_id,node_id,status,attempts,max_attempts,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,attempts=excluded.attempts,updated_at=excluded.updated_at').run(job.id,job.organizationId,job.projectId??null,job.taskId,job.nodeId,job.status,job.attempts,job.maxAttempts,job.createdAt,job.updatedAt); }
  queueJob(id:string):QueueJob|undefined { const row=this.db.prepare('SELECT * FROM queue_jobs WHERE id=?').get(id) as any; return row?{id:row.id,organizationId:row.organization_id,projectId:row.project_id??undefined,taskId:row.task_id,nodeId:row.node_id,status:row.status,attempts:row.attempts,maxAttempts:row.max_attempts,createdAt:row.created_at,updatedAt:row.updated_at}:undefined; }
  patchLifecycle(artifactId:string):PatchLifecycle|undefined { const row=this.db.prepare('SELECT artifact_id,task_id,worktree,status,validation,approved_at,applied_at FROM patch_lifecycle WHERE artifact_id=?').get(artifactId) as any; return row?{artifactId:row.artifact_id,taskId:row.task_id,worktree:row.worktree,status:row.status,validation:row.validation?JSON.parse(row.validation):undefined,approvedAt:row.approved_at??undefined,appliedAt:row.applied_at??undefined}:undefined; }
  savePatchLifecycle(record:PatchLifecycle) { this.db.prepare('INSERT INTO patch_lifecycle(artifact_id,task_id,worktree,status,validation,approved_at,applied_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(artifact_id) DO UPDATE SET worktree=excluded.worktree,status=excluded.status,validation=excluded.validation,approved_at=excluded.approved_at,applied_at=excluded.applied_at').run(record.artifactId,record.taskId,record.worktree,record.status,record.validation===undefined?null:JSON.stringify(record.validation),record.approvedAt??null,record.appliedAt??null); }
  modelHealth():StoredModelHealth[] { return this.db.prepare('SELECT id,health,reason,checked_at,cooldown_until FROM model_health').all().map((row:any)=>({id:row.id,health:row.health,reason:row.reason??undefined,checkedAt:row.checked_at,cooldownUntil:row.cooldown_until??undefined})) as StoredModelHealth[]; }
  saveModelHealth(state:StoredModelHealth) { this.db.prepare('INSERT INTO model_health(id,health,reason,checked_at,cooldown_until) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET health=excluded.health,reason=excluded.reason,checked_at=excluded.checked_at,cooldown_until=excluded.cooldown_until').run(state.id,state.health,state.reason??null,state.checkedAt,state.cooldownUntil??null); }
  addAgentRun(run:AgentRun) { this.db.prepare('INSERT OR REPLACE INTO agent_runs(id,task_id,node_id,payload) VALUES(?,?,?,?)').run(run.id,run.taskId,run.nodeId,JSON.stringify(run)); }
  updateAgentRun(run:AgentRun) { this.addAgentRun(run); }
  addFinding(taskId:string,finding:ReviewFinding) { this.db.prepare('INSERT INTO review_findings(task_id,payload,created_at) VALUES(?,?,?)').run(taskId,JSON.stringify(finding),new Date().toISOString()); }
  findings(taskId:string):ReviewFinding[] { return (this.db.prepare('SELECT payload FROM review_findings WHERE task_id=? ORDER BY id').all(taskId) as Array<{payload:string}>).map(x=>JSON.parse(x.payload)); }
  addLearningIteration(iter: Omit<LearningIteration,'id'|'createdAt'>) { const createdAt=new Date().toISOString(); const r=this.db.prepare('INSERT INTO learning_iterations(task_id,source,summary,candidate_rule,approved,created_at) VALUES(?,?,?,?,?,?)').run(iter.taskId,iter.source,iter.summary,iter.candidateRule??null,iter.approved?1:0,createdAt); return { ...iter, id:Number(r.lastInsertRowid), createdAt }; }
  learning(taskId:string) { return this.db.prepare('SELECT * FROM learning_iterations WHERE task_id=? ORDER BY id').all(taskId); }
  approveLearning(taskId:string, iterationId:number) {
    const row=this.db.prepare('SELECT id,approved FROM learning_iterations WHERE task_id=? AND id=?').get(taskId,iterationId) as {id:number;approved:number}|undefined;
    if(!row) throw new Error(`Learning iteration ${iterationId} does not exist for task ${taskId}`);
    if(row.approved) throw new Error(`Learning iteration ${iterationId} is already approved`);
    this.db.prepare('UPDATE learning_iterations SET approved=1 WHERE task_id=? AND id=?').run(taskId,iterationId);
  }
  approvedLessons() { return this.db.prepare('SELECT source,payload FROM lessons WHERE approved=1 ORDER BY id DESC LIMIT 50').all(); }
  addUpgrade(iter: Omit<UpgradeIteration,'id'|'createdAt'>) { const createdAt=new Date().toISOString(); const r=this.db.prepare('INSERT INTO upgrade_iterations(parent_id,source,target,hypothesis,change_text,evidence,status,created_at,validated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(iter.parentId??null,iter.source,iter.target,iter.hypothesis,iter.change,JSON.stringify(iter.evidence),iter.status,createdAt,iter.validatedAt??null); return {...iter,id:Number(r.lastInsertRowid),createdAt}; }
  listUpgrades(status?: UpgradeStatus) { const rows=status?this.db.prepare('SELECT * FROM upgrade_iterations WHERE status=? ORDER BY id DESC').all(status):this.db.prepare('SELECT * FROM upgrade_iterations ORDER BY id DESC').all(); return (rows as any[]).map(r=>({...r,evidence:JSON.parse(r.evidence)})); }
  updateUpgrade(id:number,status:UpgradeStatus,validatedAt?:string) {
    const row=this.db.prepare('SELECT status FROM upgrade_iterations WHERE id=?').get(id) as {status:UpgradeStatus}|undefined;
    if(!row) throw new Error(`Upgrade ${id} does not exist`);
    const allowed:Record<UpgradeStatus,UpgradeStatus[]>={candidate:['approved','rejected'],approved:['validated','rejected'],validated:['applied','rejected'],applied:['rolled_back'],rejected:[],rolled_back:[]};
    if(!allowed[row.status].includes(status)) throw new Error(`Invalid upgrade transition: ${row.status} -> ${status}`);
    this.db.prepare('UPDATE upgrade_iterations SET status=?,validated_at=? WHERE id=?').run(status,status==='validated'?validatedAt??new Date().toISOString():null,id);
  }
}
