import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Linked worktrees must not own rules in the repository-wide info/exclude. */
export function gitExcludeFile(root:string):string {
 const git=(args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
 const own=path.resolve(root,git(['rev-parse','--git-dir']));
 const common=path.resolve(root,git(['rev-parse','--git-common-dir']));
 if(own===common)return path.join(own,'info','exclude');
 const target=path.join(own,'info','acp-exclude');
 let previous='';try{previous=git(['config','--get','core.excludesFile'])}catch{}
 if(previous && path.resolve(root,previous)!==target)throw new Error('This worktree already has a custom excludes file; configure attachment exclusions explicitly before continuing.');
 git(['config','extensions.worktreeConfig','true']);
 git(['config','--worktree','core.excludesFile',target]);
 return target;
}
