import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { execCommand } from '../core/launch.js';
const exec=promisify(execFile);
export interface PreparedWorktree { path:string; dependenciesInstalled:boolean; synchronized:boolean; }
export interface PatchValidation { valid:boolean; files:string[]; reason?:string; }

/** Reads a path as git writes it: plain, or in double quotes with C-style escapes. */
function gitPath(text:string):{path:string;rest:string}|undefined {
  if(!text.startsWith('"')) return undefined;
  const bytes:number[]=[];
  for(let i=1;i<text.length;i++) {
    const char=text[i];
    if(char==='"') return {path:Buffer.from(bytes).toString('utf8'),rest:text.slice(i+1).trimStart()};
    if(char!=='\\') { bytes.push(...Buffer.from(char,'utf8')); continue; }
    const next=text[++i];
    // An escape cut off at the end of the line is not a path.
    if(next===undefined) return undefined;
    const octal=/^[0-7]{3}/.exec(text.slice(i));
    if(octal) { bytes.push(parseInt(octal[0],8)); i+=2; continue; }
    const escapes:Record<string,string>={n:'\n',t:'\t',r:'\r','"':'"','\\':'\\',a:'\x07',b:'\b',f:'\f',v:'\v'};
    bytes.push(...Buffer.from(escapes[next] ?? next,'utf8'));
  }
  return undefined;
}

const stripSide=(file:string)=>file.replace(/^[ab]\//,'');

/**
 * Paths named in the patch's own headers, quoted names and the sources of
 * renames and copies included: `git apply --numstat` reports only where a
 * rename goes, not where it comes from. Hunk lines always start with a
 * space, "+", "-" or a backslash, so they are never read as headers.
 */
function patchFiles(patch:string) {
  const files:string[]=[];
  const add=(file:string|undefined)=>{ if(file&&file!=='/dev/null'&&!files.includes(file)) files.push(file); };
  for(const line of patch.split(/\r?\n/)) {
    const plain=line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if(plain&&!plain[1].startsWith('"')) { add(plain[1]); add(plain[2]); continue; }
    if(line.startsWith('diff --git "')) {
      const first=gitPath(line.slice('diff --git '.length));
      const second=first?.rest.startsWith('"')?gitPath(first.rest):first?{path:first.rest,rest:''}:undefined;
      // A header ACP cannot read could name any file, so the patch is refused.
      if(!first||!second?.path) throw new Error(`Patch has a file header ACP cannot read: ${line}`);
      add(stripSide(first.path)); add(stripSide(second.path)); continue;
    }
    const moved=line.match(/^(?:rename|copy) (?:from|to) (.+)$/);
    if(moved) {
      const file=moved[1].startsWith('"')?gitPath(moved[1])?.path:moved[1];
      if(!file) throw new Error(`Patch has a file header ACP cannot read: ${line}`);
      add(file);
    }
  }
  return files;
}

/**
 * Every path `git apply` would touch, read by git itself. Reading only the
 * `diff --git` lines missed plain `---`/`+++` sections and quoted names,
 * which git applies all the same, so a patch could reach outside its scope.
 */
async function appliedFiles(worktree:string,patchPath:string) {
  const {stdout}=await exec('git',['apply','--numstat','-z',patchPath],{cwd:worktree,maxBuffer:16*1024*1024});
  const fields=stdout.split('\0');
  const files:string[]=[];
  for(let i=0;i<fields.length;i++) {
    const match=/^(?:\d+|-)\t(?:\d+|-)\t(.*)$/s.exec(fields[i]);
    if(!match) continue;
    // A rename leaves the third field empty and gives both paths next.
    const paths=match[1]===''?[fields[++i],fields[++i]]:[match[1]];
    for(const file of paths) if(file&&!files.includes(file)) files.push(file);
  }
  return files;
}

function scopeAllows(file:string,allowed:string[]) {
  if(file.startsWith('/')||file.split('/').includes('..')) return false;
  // `src/**` covers `src/a.ts`, not `src-private/a.ts`.
  return allowed.some(rule=>rule.endsWith('/**')?file.startsWith(`${rule.slice(0,-3)}/`):file===rule);
}
export class GitManager {
  constructor(private readonly root:string,private readonly worktreeDir:string){}
  async ensureWorktree(taskId:string){const safe=taskId.replace(/[^A-Za-z0-9_-]/g,'-');const target=path.resolve(this.worktreeDir,safe);fs.mkdirSync(this.worktreeDir,{recursive:true});if(!fs.existsSync(path.join(target,'.git'))){await exec('git',['worktree','add','-b',`acp/${safe}`,target,'HEAD'],{cwd:this.root});}return target;}
  async ensureDependencies(worktree:string){
    if(fs.existsSync(path.join(worktree,'node_modules','typescript'))) return false;
    await execCommand('npm',['ci','--ignore-scripts'],{cwd:worktree,maxBuffer:1024*1024});
    return true;
  }
  async synchronize(worktree:string){
    const status=await this.status(worktree);
    if(status.trim()) return false;
    const counts=(await exec('git',['rev-list','--left-right','--count','HEAD...main'],{cwd:worktree})).stdout.trim().split(/\s+/).map(Number);
    const [ahead,behind]=counts;
    if(ahead!==0||behind===0) return false;
    await exec('git',['merge','--ff-only','main'],{cwd:worktree});
    return true;
  }
  async prepareWorktree(taskId:string):Promise<PreparedWorktree>{
    const path=await this.ensureWorktree(taskId);
    const synchronized=await this.synchronize(path);
    return {path,dependenciesInstalled:await this.ensureDependencies(path),synchronized};
  }
  async diff(worktree:string){return (await exec('git',['diff','--no-ext-diff'],{cwd:worktree})).stdout;}
  async status(worktree:string){return (await exec('git',['status','--short'],{cwd:worktree})).stdout;}
  async validatePatch(worktree:string,patchPath:string,allowed:string[]):Promise<PatchValidation>{
    let files:string[];
    try { files=patchFiles(fs.readFileSync(patchPath,'utf8')); }
    catch(error) { return {valid:false,files:[],reason:error instanceof Error?error.message:String(error)}; }
    if(!files.length) return {valid:false,files,reason:'Patch has no supported file headers.'};
    try { for(const file of await appliedFiles(worktree,patchPath)) if(!files.includes(file)) files.push(file); }
    catch(error) { const failure=error as {stderr?:string;message?:string}; return {valid:false,files,reason:(failure.stderr||failure.message||'Patch cannot be read.').trim()}; }
    const outside=files.filter(file=>!scopeAllows(file,allowed));
    if(outside.length) return {valid:false,files,reason:`Patch changes files outside task scope: ${outside.join(', ')}`};
    try { await exec('git',['apply','--check',patchPath],{cwd:worktree}); return {valid:true,files}; }
    catch(error) { const failure=error as {stderr?:string;stdout?:string;message?:string}; return {valid:false,files,reason:(failure.stderr||failure.stdout||failure.message||'Patch cannot be applied cleanly.').trim()}; }
  }
  async applyPatch(worktree:string,patchPath:string){return exec('git',['apply','--3way',patchPath],{cwd:worktree});}
}
