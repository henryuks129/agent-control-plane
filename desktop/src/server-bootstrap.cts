import { pathToFileURL } from 'node:url';

interface Bootstrap { entry: string; args: string[]; emptyEnvironment: string[] }
const port = (process as NodeJS.Process & {parentPort?: {on(event: 'message', listener: (event: {data: Bootstrap | {stop: true}})=>void): void}}).parentPort;
if (!port) throw new Error('The desktop server bootstrap needs its parent process');
let started = false;
port.on('message', ({data}) => {
 // Desktop asks the server to stop; it goes once no approval is being written (works on Windows too, where there is no SIGTERM).
 if ('stop' in data) { if (process.listenerCount('SIGTERM')) process.emit('SIGTERM'); else process.exit(0); return; }
 if (started) return;
 started = true;
 for (const name of data.emptyEnvironment) process.env[name] = '';
 process.argv = [process.execPath, data.entry, ...data.args];
 void import(pathToFileURL(data.entry).href).catch(error => {console.error(error);process.exitCode=1});
});
