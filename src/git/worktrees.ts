import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
const exec=promisify(execFile);

// Each run and session works in a worktree of its own, so an agent's edits
// never touch the project until a person approves them.
export class GitManager {
  constructor(private readonly root:string,private readonly worktreeDir:string){}
  async ensureWorktree(taskId:string){const safe=taskId.replace(/[^A-Za-z0-9_-]/g,'-');const target=path.resolve(this.worktreeDir,safe);fs.mkdirSync(this.worktreeDir,{recursive:true});if(!fs.existsSync(path.join(target,'.git'))){await exec('git',['worktree','add','-b',`acp/${safe}`,target,'HEAD'],{cwd:this.root});}return target;}
}
