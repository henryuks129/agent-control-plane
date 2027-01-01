#!/usr/bin/env node
import os from 'node:os';
import { loadSettings } from './config.js';
import { protectAcpFolders } from './protect.js';
import { runMemoryCommand } from '../memory/cli.js';
import { runDesignCommand } from '../design/cli.js';
import { runImportCommand } from '../skills/cli.js';
import { serve } from '../mcp/server.js';
import { runRunsCommand } from '../providers/runs-cli.js';
import { runAgentsCommand } from '../providers/cli.js';
import { runCommand, runInteractive } from '../providers/detect.js';
import { resolveCommand, usage as commandList } from './command.js';
import { prepareEnvironment } from '../process/search-path.js';

// Desktop launches opt into discovery; terminal and service PATHs stay curated.
prepareEnvironment();
const VERSION='0.3.1';
if(process.argv[2]==='purge-legacy-auth'){
 if(process.argv.slice(3).join(' ')!=='--confirm-stopped'){console.error('Stop every older ACP process first. This permanently deletes saved legacy GitHub credentials. Run acp purge-legacy-auth --confirm-stopped to confirm.');process.exit(1)}
 const {purgeLegacyAuth}=await import('./legacy-auth.js');purgeLegacyAuth(loadSettings().dataDir);console.log('Legacy sign-in data removed.');process.exit(0)
}

function usage(){console.log(commandList(VERSION))}
// The desktop app runs `sessions:ask` and `sessions:work` in its main process, where exit does not
// stop this script at once: wait here, so no later branch runs or prints.
function exitNow(code:number):Promise<never>{process.exit(code);return new Promise<never>(()=>{})}
// acp's data and worktree folders are kept out of Git before anything is
// written there; a list that cannot be written stops the command.
async function prepared(){const settings=loadSettings();try{for(const line of await protectAcpFolders(process.cwd(),settings))console.error(`acp: ${line}`)}catch(error){console.error(error instanceof Error?error.message:String(error));process.exit(1)}return settings}
// The typed form (`/memory show`) becomes ACP's own name for the command here,
// once, so everything below reads one name per command.
const {command,args}=resolveCommand(process.argv.slice(2));
// Memory commands only read and write files in this project, so they need no
// database and no model key.
if(command.startsWith('memory:')){const result=runMemoryCommand(command,args,{root:process.cwd(),dataDir:(await prepared()).dataDir});console.log(result.output);process.exit(result.exitCode)}
// Agent commands start the user's own tools; they also need no database and no model key.
// Skill commands only read the shipped skills and this project's settings.
if(command.startsWith('skills:')||command==='design:check'){const result=runDesignCommand(command,args,{root:process.cwd()});console.log(result.output);process.exit(result.exitCode)}
// Import only reads the other agents' files and writes inside .acp/.
if(command.startsWith('import:')){const result=runImportCommand(args,{home:os.homedir(),root:process.cwd()});console.log(result.output);process.exit(result.exitCode)}
// Routing reads the plan readings `acp usage` stored. Loaded only for a run, so
// listing agents does not open the database.
if(command.startsWith('agents:')){const config=(await prepared());const usage=command==='agents:run'?(await import('../usage/service.js')).storedUsage(config.dataDir):undefined;const result=await runAgentsCommand(command,args,{root:process.cwd(),worktreeDir:config.worktreeDir,dataDir:config.dataDir},{run:runCommand,interactive:runInteractive,say:line=>console.log(line),usage});console.log(result.output);process.exit(result.exitCode)}
// Usage opens only its own tables.
if(command.startsWith('usage:')){const [{runUsageCommand},{rpcSession}]=await Promise.all([import('../usage/cli.js'),import('../usage/probes.js')]);const result=await runUsageCommand(command,args,{dataDir:(await prepared()).dataDir},{rpc:rpcSession,now:()=>new Date()});if(result.output)console.log(result.output);process.exit(result.exitCode)}
if(command.startsWith('runs:')){const result=await runRunsCommand(command,args,{root:process.cwd()});console.log(result.output);process.exit(result.exitCode)}
// Started by an agent, in its worktree, for one turn: it offers only the tool that asks the person.
if(command==='sessions:ask'){const [dataDir,sessionId,turn,launch]=args;if(!launch||!Number.isInteger(Number(turn))){console.error('acp: sessions:ask is started by acp itself');await exitNow(1)}const {askTool}=await import('../sessions/ask.js');await serve(process.stdin,process.stdout,{root:process.cwd(),dataDir},[askTool({dataDir,sessionId,turn:Number(turn),launch})]);await exitNow(0)}
// Session commands need the database, but no model key.
if(command.startsWith('sessions:')){const config=(await prepared());const where={root:process.cwd(),worktreeDir:config.worktreeDir,dataDir:config.dataDir};const [{runSessionsCommand},{realSessionDeps}]=await Promise.all([import('../sessions/cli.js'),import('../sessions/process.js')]);const result=await runSessionsCommand(command,args,where,{...realSessionDeps(where),write:text=>process.stdout.write(text)});if(result.output)console.log(result.output);await exitNow(result.exitCode)}
// Chats read the agents' own files and ACP's database; no model key.
if(command==='chats:list'){const config=(await prepared());const [{runChatsCommand},{realChatDeps},{projectOf}]=await Promise.all([import('../chats/cli.js'),import('../chats/service.js'),import('../sessions/service.js')]);const root=await projectOf(process.cwd()).catch(()=>process.cwd());const result=await runChatsCommand(args,{root,dataDir:config.dataDir},realChatDeps());console.log(result.output);process.exit(result.exitCode)}
// The MCP server owns standard output: every line on it is a protocol message.
if(command==='mcp'){await serve(process.stdin,process.stdout,{root:process.cwd(),dataDir:(await prepared()).dataDir});process.exit(0)}
if(command==='help'){usage();process.exit(0)}
if(command==='doctor'){const settings=loadSettings();console.log(JSON.stringify({version:VERSION,node:process.version,...settings},null,2));process.exit(0)}
// The server opens the database only when a request needs it.
// Asks the running server for a single-use browser code; opens no database.
if(command==='open'){const settings=(await prepared());const [{openAcp,systemLaunch,localBase},{apiToken}]=await Promise.all([import('./open.js'),import('../sessions/api.js')]);process.exit(await openAcp(localBase(settings.uiHost,settings.uiPort),apiToken(settings.dataDir),{say:line=>console.log(line),launch:systemLaunch()}))}
if(command==='ui'){
  const settings=(await prepared());const {startUi}=await import('./ui.js');const server=startUi(settings,settings.uiPort,settings.uiHost);
  // Git writes an approval's files in a child that would outlive this process; stop only once it is done.
  const {writesFinished}=await import('../app/decisions.js');
  const stop=()=>{server.close();void writesFinished().then(()=>process.exit(0));};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
}
else {usage();process.exit(1)}
