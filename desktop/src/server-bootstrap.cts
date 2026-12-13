import { pathToFileURL } from 'node:url';

interface Bootstrap { entry: string; args: string[]; emptyEnvironment: string[] }
const port = (process as NodeJS.Process & {parentPort?: {once(event: 'message', listener: (event: {data: Bootstrap})=>void): void}}).parentPort;
if (!port) throw new Error('The desktop server bootstrap needs its parent process');
port.once('message', ({data}) => {
 for (const name of data.emptyEnvironment) process.env[name] = '';
 process.argv = [process.execPath, data.entry, ...data.args];
 void import(pathToFileURL(data.entry).href).catch(error => {console.error(error);process.exitCode=1});
});
