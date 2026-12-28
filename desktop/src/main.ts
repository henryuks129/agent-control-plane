// acp's desktop app: the acp web app in a native window, with acp's own
// server (`acp ui`) running inside the app. ADR-0010 explains each choice.
//
// The page is the same one a browser gets from `acp ui`. It runs sandboxed,
// with no Node and no filesystem access; everything native (menu, titlebar,
// dialogs, the server's lifecycle) lives here in the main process.

import { app, BrowserWindow, dialog, Menu, session, shell, utilityProcess, type MenuItemConstructorOptions, type UtilityProcess, type WebContents } from 'electron';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contentSecurityPolicy, inlineScriptHashes } from './core/csp.js';
import { menuTemplate, type MenuItem } from './core/menu.js';
import { navigation, permissionAllowed, authorizeDesktopRequest, responseVerdict, requestAllowed } from './core/policy.js';
import { rememberProject } from './core/recent.js';
import { freePort, serverEnvironment, serverLaunch, serverBootstrap, waitForHealth, closeLogWhenDone, errorTail } from './core/server.js';
import { parseShellPath, shellPathCommand } from './core/shell-path.js';
import { windowOptions } from './core/window.js';
import { parseWorkerArgs, workerArgv, type WorkerRequest } from './core/worker.js';
import { oneAtATime, quitWithoutWindow } from './core/queue.js';
import { replaceServer, switchFailure } from './core/switch.js';
import { UPDATE_FEED, UPDATE_KEYS } from './core/update/keys.js';
import { fetchSmall, findUpdate, tellPerson, verifyInstaller, type Found } from './core/update/updater.js';
import { download } from './core/update/download.js';
import { installKind, installPlan, othersCanWrite, placeAppImage, privateDir, startDetached } from './core/update/install.js';
import { busyWords, groupAlive, installGate, listWorkers, stopForUpdate, stopWorkerGroup, withWorkingThreads, type Gate, type Worker } from './core/update/agents.js';
import { appBundle, bundleDigest, canWrite, expectStart, macRefusal, placeBesideApp, reportStart, stageMacUpdate, startMacSwap } from './core/update/mac.js';
import { finishRestore, readRestore, restoreScript, SNAPSHOT_SCRIPT, writeRestore } from './core/update/restore.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = 'https://github.com/henryuks129/agent-control-plane';
// Only for CI: start, load the page, save a screenshot and quit.
const SMOKE = process.env.ACP_DESKTOP_SMOKE === '1';
// Smoke runs must never replace a developer's recent projects or app settings.
if (SMOKE) app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'acp-desktop-smoke-')));

app.setName('acp');
// Every renderer is sandboxed, including any created by mistake later.
app.enableSandbox();

// acp's server starts session workers by running this binary again in worker mode.
const worker = parseWorkerArgs(process.argv);
if (worker !== undefined) {
  runWorker(worker);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0];
    // With no project open yet, ask for one rather than show an empty window.
    if (!window) return void (server ? openWindow() : chooseProject());
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.whenReady().then(start).catch(error => fail(error));
}

/**
 * A session's background worker: acp's own CLI with `sessions:work`, run in
 * this process. No window, no Dock icon, and not the single instance (the
 * worker must not wake the open window). It keeps going after the app quits.
 */
function runWorker(request: WorkerRequest | 'invalid') {
  if (request === 'invalid') {
    console.error('acp: refused a malformed session worker request');
    return app.exit(2);
  }
  app.dock?.hide();
  const entry = path.join(acpRoot(), 'dist', 'src', 'cli', 'main.js');
  process.argv = workerArgv(process.execPath, entry, request);
  import(pathToFileURL(entry).href).catch(error => { console.error(error); app.exit(1); });
}

// ---- Settings: the app's own preferences, never acp's state ----

interface Settings { recent: string[] }
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings(): Settings {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) as Partial<Settings>;
    return { recent: Array.isArray(parsed.recent) ? parsed.recent.filter((item): item is string => typeof item === 'string') : [] };
  } catch { return { recent: [] }; }
}
function writeSettings(settings: Settings) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

// ---- acp's server ----

/** acp inside the app, or the repository itself while developing. */
function acpRoot() { return app.isPackaged ? path.join(process.resourcesPath, 'acp') : path.resolve(here, '..', '..'); }

// Origins of servers this app started that are stopped or gone. The window
// may still show a page from one while the next starts; nothing answering
// there now is acp, so its responses are refused.
const retired = new Set<string>();
let server: { process: UtilityProcess; origin: string; project: string; token: string; instance: string; exit?: string; gone?: boolean } | undefined;
let shellPath: Promise<string | undefined> | undefined;

/** The login shell's PATH, asked once, never longer than five seconds. */
function loginShellPath(): Promise<string | undefined> {
  shellPath ??= new Promise(resolve => {
    const command = shellPathCommand(process.platform, process.env);
    if (!command) return resolve(undefined);
    execFile(command.file, command.args, { timeout: 5000, encoding: 'utf8' }, (_error, stdout) => resolve(parseShellPath(stdout ?? '')));
  });
  return shellPath;
}

function serverLog() {
  const folder = app.getPath('logs');
  fs.mkdirSync(folder, { recursive: true });
  return fs.createWriteStream(path.join(folder, 'server.log'), { flags: 'a' });
}

async function startServer(project: string, wanted: () => boolean = () => true) {
  // Cached pages and assets carry an earlier server's instance; one that
  // used the same port would have them refused. They are local, so cheap to load again.
  await session.defaultSession.clearCache();
  // A start given up on (its time ran out) must not go on to start a server later.
  if (!wanted()) throw new Error('This start was given up on');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const launch = serverLaunch({ acpRoot: acpRoot(), project });
  const env = serverEnvironment({ base: process.env, port, shellPath: await loginShellPath() });
  const instance = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  env.ACP_DESKTOP_INSTANCE = instance;
  env.ACP_API_TOKEN = token;
  // In development Electron needs the app folder to start the worker mode again.
  if (!app.isPackaged) env.ACP_DESKTOP_APP = app.getAppPath();
  // The server's own execPath is a helper on macOS; workers must run the app itself.
  env.ACP_DESKTOP_EXEC = process.execPath;
  const log = serverLog();
  log.write(`\n--- ${new Date().toISOString()} starting acp in ${project} on ${origin}\n`);
  const child = utilityProcess.fork(path.join(here, 'server-bootstrap.cjs'), [], { cwd: launch.cwd, env: env as NodeJS.ProcessEnv, stdio: 'pipe', serviceName: 'acp server' });
  child.postMessage(serverBootstrap(launch.entry, launch.args, env));
  const current: NonNullable<typeof server> = { process: child, origin, project, token, instance };
  // A new server may get a port an earlier one used; its answers are checked by instance.
  retired.delete(origin);
  server = current;
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  const said = errorTail();
  child.stderr?.on('data', chunk => said.add(chunk));
  // The exit can arrive before the last of stderr; wait for it (a second at most) so the message has the reason.
  const errorsDone = new Promise<void>(resolve => { if (!child.stderr) resolve(); else { child.stderr.once('end', resolve); child.stderr.once('close', resolve); } });
  const exited = new Promise<string>(resolve => child.on('exit', code => {
    current.gone = true;
    retired.add(origin);
    void Promise.race([errorsDone, new Promise(done => setTimeout(done, 1000))]).then(() => { current.exit = said.exitMessage(code); resolve(current.exit); });
  }));
  void closeLogWhenDone(log, [child.stdout, child.stderr], exited);
  await waitForHealth(origin, { exited: () => current.exit, instance });
  if (!wanted()) { if (server === current) server = undefined; retired.add(origin); child.kill(); throw new Error('This start was given up on'); }
  smokeSteps?.push('new server started');
  if (smokeSteps) smokeStep('new server started');
  return current;
}

/** Asks the server to stop, and ends it after five seconds if it has not. */
async function stopServer() {
  const current = server;
  server = undefined;
  if (current) retired.add(current.origin);
  if (!current || current.gone) return;
  await new Promise<void>(resolve => {
    // Asked first, so an approval Git is still writing finishes before the
    // server goes; ended after 10 seconds, killed after 15.
    const ask = setTimeout(() => current.process.kill(), 10_000);
    const force = setTimeout(() => { if (current.process.pid) try { process.kill(current.process.pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }, 15_000);
    current.process.once('exit', () => { clearTimeout(ask); clearTimeout(force); resolve(); });
    current.process.postMessage({ stop: true });
  });
}

// ---- Security for every page the app shows ----

let policy = contentSecurityPolicy([]);

function readPolicy() {
  const index = path.join(acpRoot(), 'web', 'dist', 'index.html');
  policy = contentSecurityPolicy(fs.existsSync(index) ? inlineScriptHashes(fs.readFileSync(index, 'utf8')) : []);
}

function lockDown() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_contents, permission, callback) => callback(permissionAllowed(permission)));
  ses.setPermissionCheckHandler((_contents, permission) => permissionAllowed(permission));
  // Nothing from a page left over from a stopped server reaches its port.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const cancel = !requestAllowed(details.url, server, retired);
    if (cancel && SMOKE) smokeCancelled.push(details.url);
    callback({ cancel });
  });
  // The credential stays in the main process, including across page reloads.
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    // Once the server has exited, whatever answers on its port is not acp and gets no credential.
    if (!server || server.gone || !authorizeDesktopRequest(details.url, server.origin, details.webContentsId, window?.webContents.id)) return callback({requestHeaders: details.requestHeaders});
    const headers = {...details.requestHeaders};
    for (const name of Object.keys(headers)) if (name.toLowerCase() === 'authorization') delete headers[name];
    callback({requestHeaders: {...headers, Authorization: `Bearer ${server.token}`}});
  });
  ses.webRequest.onHeadersReceived((details, callback) => {
    // Only acp's own answers get the policy; the window shows nothing else.
    const verdict = responseVerdict(details.url, server, retired, details.responseHeaders);
    if (verdict === 'other') return callback({});
    if (verdict === 'cancel') return callback({ cancel: true });
    const headers = { ...details.responseHeaders };
    for (const name of Object.keys(headers)) if (name.toLowerCase() === 'content-security-policy') delete headers[name];
    callback({ responseHeaders: { ...headers, 'Content-Security-Policy': [policy] } });
  });
  app.on('web-contents-created', (_event, contents) => guard(contents));
}

function guard(contents: WebContents) {
  const decide = (url: string) => (server ? navigation(url, server.origin) : 'deny');
  const openOutside = (url: string) => { if (decide(url) === 'external') void shell.openExternal(url); };
  contents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  contents.on('will-navigate', (event, url) => { if (decide(url) !== 'allow') { event.preventDefault(); openOutside(url); } });
  contents.on('will-redirect', (event, url) => { if (decide(url) !== 'allow') event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
}

// ---- The window ----

let window: BrowserWindow | undefined;

/** `load` is false when the caller loads the page itself and needs to know whether it loaded. */
function openWindow(load = true) {
  window = new BrowserWindow(windowOptions(process.platform, path.join(here, 'preload.cjs')));
  window.once('ready-to-show', () => { if (!SMOKE) window?.show(); });
  window.on('closed', () => { window = undefined; });
  if (server && load) void window.loadURL(`${server.origin}/`);
  if (server && process.platform === 'darwin') window.setRepresentedFilename(server.project);
  return window;
}

const queued = oneAtATime();
/** One open at a time: each stops the current server and starts another. */
function openProject(project: string) { return queued(() => openProjectNow(project)); }

let attempts = 0;

async function openProjectNow(project: string) {
  const settings = readSettings();
  settings.recent = rememberProject(settings.recent, project);
  writeSettings(settings);
  buildMenu(settings.recent);
  for (;;) {
    const attempt = ++attempts;
    try {
      let started!: Awaited<ReturnType<typeof startServer>>;
      let shown!: BrowserWindow;
      await replaceServer({
        stop: stopServer,
        unload: async () => { await window?.loadURL('about:blank'); },
        start: async () => { started = await startServer(project, () => attempt === attempts); },
        // Awaited for a new window too: a page that fails to load goes to the retry dialog.
        load: async () => { shown = window ?? openWindow(false); await shown.loadURL(`${started.origin}/`); },
      }, Boolean(window));
      if (process.platform === 'darwin') shown.setRepresentedFilename(project);
      return;
    } catch (error) {
      // Whatever of this attempt finishes late changes nothing now.
      attempts++;
      await stopServer();
      if (SMOKE) throw error;
      // An old page that would not close stays as it is: no new server starts while it may show.
      const { response } = await dialog.showMessageBox({
        type: 'error',
        message: switchFailure(error),
        detail: `${error instanceof Error ? error.message : String(error)}\n\nProject: ${project}\nLog: ${path.join(app.getPath('logs'), 'server.log')}`,
        buttons: ['Try Again', 'Choose Another Project…', 'Show Log', 'Quit'],
        defaultId: 0,
        cancelId: 3,
      });
      // Not awaited: the choice opens through the queue this open is still holding.
      if (response === 1) return void chooseProject();
      if (response === 2) await shell.openPath(app.getPath('logs'));
      if (response === 3) return app.quit();
    }
  }
}

async function chooseProject() {
  const result = await dialog.showOpenDialog({ title: 'Open a project folder', buttonLabel: 'Open', properties: ['openDirectory', 'createDirectory'] });
  if (result.canceled || !result.filePaths[0]) {
    if (quitWithoutWindow(process.platform, Boolean(window))) app.quit();
    return;
  }
  await openProject(result.filePaths[0]);
}

// ---- The menu ----

function buildMenu(recent: string[]) {
  const toElectron = (item: MenuItem): MenuItemConstructorOptions => {
    const { action, project, submenu, ...rest } = item;
    const options = { ...rest } as MenuItemConstructorOptions;
    if (submenu) options.submenu = submenu.map(toElectron);
    if (action) options.click = () => void run(action, project);
    return options;
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(process.platform, { appName: 'acp', dev: !app.isPackaged, recent, update: update?.manifest.version, waiting }).map(toElectron)));
}

async function run(action: NonNullable<MenuItem['action']>, project?: string) {
  if (action === 'open-project') return chooseProject();
  if (action === 'open-recent' && project) return openProject(project);
  if (action === 'reload-server' && server) return openProject(server.project);
  if (action === 'open-docs') return shell.openExternal(`${REPO}#readme`);
  if (action === 'report-issue') return shell.openExternal(`${REPO}/issues/new/choose`);
  if (action === 'show-logs') return void shell.openPath(app.getPath('logs'));
  if (action === 'check-updates' && waiting) { reask = true; return wakeWaiting?.(); }
  if (action === 'check-updates') return update ? offerUpdate(update) : checkForUpdates(true);
}

// ---- Updates (ADR-0010, Updates) ----
// The app finds, downloads and installs its own updates, never through a
// browser: a list signed with a key built into the app says which files
// belong to the release, and each download must match it.

let update: Found | undefined;
let updating = false;
let toldRefusal = false;
const restoreFile = () => path.join(app.getPath('userData'), 'restore.json');
const updateLog = () => path.join(app.getPath('logs'), 'update.log');
const logUpdate = (line: string) => { try { fs.appendFileSync(updateLog(), `${new Date().toISOString()} ${line}\n`); } catch { /* the log is a help, not a need */ } };

/** Looks for a newer version; `asked` when the person chose the menu item, so every answer is shown. */
async function checkForUpdates(asked: boolean) {
  const kind = app.isPackaged ? installKind(process.platform, process.execPath, process.env) : null;
  if (!kind) {
    if (asked) await dialog.showMessageBox({ type: 'info', message: 'This copy of acp cannot update itself', detail: app.isPackaged ? 'Install acp from its installer to get updates in the app.' : 'Updates work in the installed app, not in a development build.' });
    return;
  }
  try {
    const found = await findUpdate({ feed: UPDATE_FEED, current: app.getVersion(), keys: UPDATE_KEYS, platform: process.platform, arch: process.arch, kind, fetchBytes: url => fetchSmall(url), quietWithoutKeys: !asked });
    if (!found) {
      if (asked) await dialog.showMessageBox({ type: 'info', message: 'acp is up to date', detail: `You have ${app.getVersion()}, the latest version.` });
      return;
    }
    update = found;
    buildMenu(readSettings().recent);
    logUpdate(`found ${found.manifest.version}`);
    await offerUpdate(found);
  } catch (error) {
    logUpdate(`check failed: ${error instanceof Error ? error.message : String(error)}`);
    // A refused list is shown once a run even unasked: this copy can no longer take updates.
    if (!asked && toldRefusal) return;
    if (!asked && tellPerson(error, asked)) toldRefusal = true;
    if (tellPerson(error, asked)) await dialog.showMessageBox({ type: 'warning', message: 'acp could not check for updates', detail: error instanceof Error ? error.message : String(error) });
  }
}

async function offerUpdate(found: Found) {
  if (updating) return;
  const options = {
    type: 'info' as const,
    message: `acp ${found.manifest.version} is available`,
    detail: `${found.manifest.notes ? `${found.manifest.notes}\n\n` : ''}You have ${app.getVersion()}. acp downloads it (${Math.ceil(found.file.size / 1_000_000)} MB), installs it once no agent is working, and starts again on this project and page. Drafts are kept.`,
    buttons: ['Install and Restart', 'Later'],
    defaultId: 0,
    cancelId: 1,
  };
  // On the window, so it shows with acp wherever acp is, not on its own.
  const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
  if (response === 0) await installUpdate(found);
}

let waiting = false;
let reask = false;
let wakeWaiting: (() => void) | undefined;
const runText = async (file: string, args: string[]) => (await new Promise<string>((resolve, reject) => execFile(file, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 20_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout))))).toString();

/** Calls this app's own server with its token, from the main process; an answer that is not 2xx throws. */
async function serverCall<T>(route: string, body?: unknown): Promise<T> {
  const current = server;
  if (!current || current.gone) throw new Error('acp’s server is not running');
  const response = await fetch(`${current.origin}${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${current.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`acp’s server answered ${response.status}`);
  return await response.json() as T;
}

/** Holds or lets go of the server's turns. With no server, no turn of the app's can start, so there is nothing to hold. */
async function holdServer(on: boolean): Promise<void> {
  if (!server) return;
  const { held } = await serverCall<{ held: boolean }>('/api/desktop/hold', { on });
  if (held !== on) throw new Error('acp’s server did not take the hold');
}

/** Every project's workers, and this project's threads acp counts as working; null when either cannot be read. */
async function listAgents(): Promise<Worker[] | null> {
  const workers = await listWorkers(process.platform, process.execPath, runText, { appImageMounts: process.env.APPDIR ? path.dirname(process.env.APPDIR) : undefined });
  const threads = server ? await serverCall<{ threads: Array<{ id: string; status: string; turns: number }> }>('/api/app/threads').then(answer => answer.threads, () => null) : undefined;
  return withWorkingThreads(workers, threads);
}

/** This project's thread names by id; empty when they cannot be read. */
async function threadNames(): Promise<Map<string, string>> {
  try { return new Map((await serverCall<{ threads: Array<{ id: string; name: string }> }>('/api/app/threads')).threads.map(thread => [thread.id, thread.name])); } catch { return new Map(); }
}

/**
 * Says the update waits for the agents, and offers to stop them and install
 * now, naming what would stop. Nothing is stopped unless the person says so.
 */
async function askWhileAgentsWork(version: string, gate: Gate) {
  const show = (options: Electron.MessageBoxOptions) => (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
  if (gate.state !== 'busy') {
    await show({ type: 'info', message: `acp ${version} installs when your agents finish`, detail: 'acp cannot tell right now whether agents are working, so it waits and looks again every few seconds. The update is downloaded and ready.', buttons: ['OK'] });
    return;
  }
  const names = await threadNames();
  const words = busyWords(gate.workers, names);
  const { response } = await show({ type: 'info', message: `acp ${version} installs when your agents finish`, detail: `Working now: ${words}. The update is downloaded and ready; acp installs it and starts again as soon as they finish.`, buttons: ['Install When They Finish', 'Stop Them and Install Now'], defaultId: 0, cancelId: 0 });
  if (response !== 1) return;
  const sure = await show({ type: 'warning', message: `Stop ${words}?`, detail: 'Each agent stops where it is, as if you pressed Stop. What it has changed so far stays in its worktree. Then acp installs the update and starts again.', buttons: ['Stop and Install', 'Cancel'], defaultId: 1, cancelId: 1 });
  if (sure.response !== 0) return;
  const taskkill = (pid: number) => { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); };
  const stopped = await stopForUpdate(gate.workers, new Set(names.keys()), {
    hold: holdServer,
    list: listAgents,
    stopThread: async (id, turn) => { await serverCall(`/api/app/threads/${encodeURIComponent(id)}/stop`, { turn }); },
    stopGroup: pid => stopWorkerGroup(pid, { taskkill }),
    groupAlive,
    log: logUpdate,
  });
  logUpdate(`stopped ${stopped} of ${gate.workers.length} agent(s) to install ${version}`);
}

/** Starts `file` once this process has gone, so the single-instance lock is free for it. */
function relaunchAfterQuit(file: string) {
  return startDetached('/bin/sh', ['-c', 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; exec "$2"', 'acp-relaunch', String(process.pid), file]);
}

async function installUpdate(found: Found) {
  if (updating) return;
  updating = true;
  const kind = installKind(process.platform, process.execPath, process.env)!;
  const version = found.manifest.version;
  let work: string | undefined;
  let placed: string | undefined;
  // Once the new version is in place, a failure is about starting it, not about the old one.
  let installed = false;
  try {
    const appPath = kind === 'mac-app' ? appBundle(process.execPath) : null;
    if (kind === 'mac-app') {
      const refusal = appPath ? macRefusal(appPath, canWrite) : 'acp could not tell where it is installed.';
      if (refusal) throw new Error(refusal);
    }
    const appImage = process.env.APPIMAGE;
    if (kind === 'appimage') {
      const folder = path.dirname(appImage!);
      if (!canWrite(folder)) throw new Error(`acp cannot replace itself in ${folder}: that folder is not writable for you.`);
      if (othersCanWrite(folder)) throw new Error(`acp does not replace itself in ${folder}: other people can change files there. Move the AppImage to a folder of your own and update again.`);
    }
    // Downloaded, checked and (on a Mac) unpacked where only this user can
    // change it, so what is started is what was checked.
    const updates = path.join(app.getPath('userData'), 'updates');
    // What an earlier update left (an installer, a swapped-out folder) is done with.
    fs.rmSync(updates, { recursive: true, force: true });
    work = privateDir(updates);
    logUpdate(`downloading ${found.url}`);
    const saved = await download(found.url, work, found.file, {
      allowHttp: UPDATE_FEED.startsWith('http://127.0.0.1:'),
      onProgress: (done, total) => window?.setProgressBar(done / total),
    });
    window?.setProgressBar(2); // indeterminate while it installs
    const staged = kind === 'mac-app' && appPath ? await stageMacUpdate(saved, appPath, version, work) : null;
    const unpacked = staged ? await bundleDigest(staged) : null;
    // Copied beside the app, so the swap only renames on that disk; a copy
    // that runs out of room fails here, with the old app untouched.
    placed = staged && appPath && unpacked ? await placeBesideApp(staged, appPath, unpacked) : undefined;
    // Each install step first checks the very file it installs again, against
    // the signed list, so a check made when the download ended is not the only one.
    const checkAgain = async () => {
      await verifyInstaller(saved, found, UPDATE_KEYS, app.getVersion());
      if (placed && await bundleDigest(placed) !== unpacked) throw new Error('The unpacked update changed before it was installed; it was not installed.');
    };
    // Installed only while no agent works (docs/decisions/ADR-0010, Updates):
    // the final check, the hold on the server and the install run as one
    // step of the project-switch queue, so they see one server.
    for (let asked = false; ;) {
      const gate = await queued(async () => {
        const gate = await installGate({ hold: holdServer, list: listAgents });
        if (gate.state !== 'go') return gate;
        try {
          // Saved before anything is installed: if it cannot be saved, nothing changes.
          await saveRestore();
          await checkAgain();
          if (kind === 'deb') {
            const plan = installPlan('deb', saved, { exe: process.execPath }, found.file.sha256);
            // The system's own password prompt; the app waits for it and stays as it is if it is cancelled.
            const code = await new Promise<number | null>(resolve => { const child = spawn(plan.file!, plan.args, { stdio: 'ignore' }); child.once('error', () => resolve(null)); child.once('exit', resolve); });
            if (code !== 0) throw new Error(code === null ? 'This computer has no pkexec to ask for the password that installing a .deb needs.' : 'The .deb was not installed (the password prompt was closed, or dpkg failed).');
            installed = true;
            await saveRestore().catch(() => undefined);
          }
          if (placed && appPath) await startMacSwap(work!, process.pid, appPath, placed, updateLog(), expectStart(app.getPath('userData'), version), path.basename(process.execPath));
          else if (kind === 'nsis') { const plan = installPlan('nsis', saved, { exe: process.execPath }); await startDetached(plan.file!, plan.args); }
          else if (kind === 'appimage') {
            const plan = installPlan('appimage', saved, { exe: process.execPath, appImage });
            placeAppImage(plan.replace!.from, plan.replace!.to, found.file.sha256);
            installed = true;
            await relaunchAfterQuit(plan.relaunch!);
          } else if (kind === 'deb') await relaunchAfterQuit(process.execPath);
          logUpdate(`installing ${version}; restarting`);
          app.quit();
        } catch (error) {
          if (!installed) await holdServer(false).catch(() => undefined);
          throw error;
        }
        return gate;
      });
      if (gate.state === 'go') return;
      waiting = true;
      buildMenu(readSettings().recent);
      if (!asked || reask) {
        asked = true;
        reask = false;
        await askWhileAgentsWork(version, gate);
      }
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 10_000); wakeWaiting = () => { clearTimeout(timer); resolve(); }; });
      wakeWaiting = undefined;
    }
  } catch (error) {
    updating = false;
    waiting = false;
    window?.setProgressBar(-1);
    if (!installed) finishRestore(restoreFile());
    if (work) fs.rmSync(work, { recursive: true, force: true });
    if (placed) fs.rmSync(placed, { recursive: true, force: true });
    // fetch puts the network's own reason in `cause`.
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const reason = `${error instanceof Error ? error.message : String(error)}${cause ? ` (${cause.code ?? cause.message})` : ''}`;
    logUpdate(`update failed${installed ? ' after installing' : ''}: ${reason}`);
    if (installed) await dialog.showMessageBox({ type: 'warning', message: `acp ${version} is installed, but could not start again`, detail: `${reason}\n\nQuit acp and open it again to use ${version}.` });
    else await dialog.showMessageBox({ type: 'error', message: `acp ${version} was not installed`, detail: `${reason}\n\nacp ${app.getVersion()} is still installed and keeps working.` });
  }
}

/**
 * The project, the page and the page's saved state (drafts among it), for
 * the start after the update. The project and the page come from one
 * server: if a switch replaced it meanwhile, nothing is saved.
 */
async function saveRestore() {
  const current = server;
  if (!current) return;
  let page: { url?: string; storage?: Record<string, string> } = {};
  try { page = JSON.parse(await window?.webContents.executeJavaScript(SNAPSHOT_SCRIPT) ?? '{}'); } catch { /* the project alone still comes back */ }
  if (server !== current) throw new Error('The project changed while acp was getting ready to restart; try the update again.');
  writeRestore(restoreFile(), { project: current.project, url: page.url ?? '/', storage: page.storage ?? {} });
}

// ---- Starting and quitting ----

/** The project named on the command line, the last one opened, or none. */
function firstProject(): string | undefined {
  const named = process.env.ACP_DESKTOP_PROJECT ?? process.argv.slice(app.isPackaged ? 1 : 2).find(arg => !arg.startsWith('-'));
  const candidates = [named, readSettings().recent[0]].filter((item): item is string => Boolean(item));
  return candidates.map(item => path.resolve(item)).find(item => fs.existsSync(item) && fs.statSync(item).isDirectory());
}

async function start() {
  app.setAboutPanelOptions({ applicationName: 'acp', applicationVersion: app.getVersion(), website: REPO });
  readPolicy();
  lockDown();
  buildMenu(readSettings().recent);
  // Tells a waiting update swap that this version runs, so it keeps it.
  if (process.platform === 'darwin') reportStart(app.getPath('userData'), app.getVersion());
  // After an update the app comes back where it was: project, page and drafts.
  // The saved state stays until the page has taken it, so a start that
  // fails before then brings it back next time (for ten minutes).
  const restore = SMOKE ? null : readRestore(restoreFile());
  if (restore && !fs.existsSync(restore.project)) finishRestore(restoreFile());
  const project = restore && fs.existsSync(restore.project) ? restore.project : firstProject();
  if (project) await openProject(project);
  else if (SMOKE) throw new Error('ACP_DESKTOP_PROJECT is needed for the smoke test');
  else await chooseProject();
  if (restore && window && server?.project === restore.project) {
    const taken = await window.webContents.executeJavaScript(restoreScript(restore.storage, restore.url)).catch(() => false);
    if (taken === true) finishRestore(restoreFile());
  }
  if (SMOKE) return smoke();
  // A first look a little after start, then every six hours; quiet unless there is something to install.
  setTimeout(() => void checkForUpdates(false), 20_000);
  setInterval(() => void checkForUpdates(false), 6 * 60 * 60_000);
}

/** In a smoke run's project switch, what happened, in order. */
let smokeSteps: string[] | undefined;
/** In a smoke run, every request the app cancelled. */
const smokeCancelled: string[] = [];

/** Waits up to 20 seconds for the web app to draw real text, not only its loading placeholder; returns its start. */
async function drawnText(shown: BrowserWindow): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !(await shown.webContents.executeJavaScript("document.getElementById('root')?.innerText.trim().length > 0"))) await new Promise(resolve => setTimeout(resolve, 250));
  return shown.webContents.executeJavaScript("document.getElementById('root')?.innerText.trim().slice(0, 80) ?? ''");
}

/**
 * CI only: switches to a second project the way the menu does, and reports
 * the order things really happened in, whether the page could still reach
 * the old server, and what the new one serves.
 */
const smokeStep = (step: string) => console.log(`ACP_DESKTOP_SMOKE_STEP ${step} ${new Date().toISOString()}`);

async function smokeSwitch(shown: BrowserWindow, project: string) {
  const old = server!;
  const steps: string[] = [];
  smokeSteps = steps;
  old.process.once('exit', () => { steps.push('old server exited'); smokeStep('old server exited'); });
  const blank = () => { if (shown.webContents.getURL() === 'about:blank') { steps.push('blank page loaded'); smokeStep('blank page loaded'); } };
  shown.webContents.on('did-finish-load', blank);
  smokeStep('switching');
  try { await openProject(path.resolve(project)); } finally { shown.webContents.off('did-finish-load', blank); smokeSteps = undefined; }
  smokeStep('switched');
  const text = await drawnText(shown);
  smokeStep('new page drawn');
  // A request in the window's session to the old server's origin must be cancelled by
  // the app itself, not merely fail because nothing listens there now. If the
  // new server got the same port, that origin is the new server's and is meant
  // to be reached; the old server has exited (see steps).
  const portReused = old.origin === server?.origin;
  const probe = `${old.origin}/healthz?smoke-switch`;
  // Sent through the window's session, not from the page: the page's own CSP
  // (connect-src 'self') already stops it in the renderer, before the request
  // hooks this check is about would ever see it.
  // Bounded: a request the guard cancelled must not hold the check up if it never settles.
  if (!portReused) await Promise.race([shown.webContents.session.fetch(probe).then(() => true, () => false), new Promise(resolve => setTimeout(resolve, 5000))]);
  smokeStep('probe sent through the session');
  // Only a probe the app's guard saw and cancelled counts: one that never left the page proves nothing.
  const oldServerReached = portReused ? false : !smokeCancelled.includes(probe);
  // A second check: the page itself cannot get an answer from the old origin either.
  const pageReachedOld = portReused ? false : await shown.webContents.executeJavaScript(`fetch(${JSON.stringify(`${old.origin}/healthz?smoke-page`)}, { mode: 'no-cors' }).then(() => true, () => false)`);
  smokeStep('page probe done');
  const overview = await fetch(`${server?.origin}/api/app/overview`, { headers: { Authorization: `Bearer ${server?.token}` } }).then(response => response.json()) as { project?: { root?: string } };
  return { steps, root: overview.project?.root ?? null, oldServerReached, pageReachedOld, portReused, origin: server?.origin, pageOrigin: new URL(shown.webContents.getURL()).origin, text };
}

/**
 * CI only: the server dies without being asked, and a stand-in starts
 * listening on its port at once. The page then asks its own origin (which its
 * CSP allows) for data. Nothing may reach the stand-in: no request, no token.
 */
async function smokeCrash(shown: BrowserWindow) {
  const live = server!;
  const port = Number(new URL(live.origin).port);
  const seen: Array<{ url?: string; token: boolean; afterGone: boolean }> = [];
  const standIn = http.createServer((request, response) => { seen.push({ url: request.url, token: Boolean(request.headers.authorization), afterGone: live.gone === true }); response.end('{}'); });
  // Bound in the exit handler, so it is listening while the exit's reason is still being read.
  const bound = new Promise<boolean>(resolve => live.process.once('exit', () => {
    standIn.once('error', () => resolve(false));
    standIn.listen(port, '127.0.0.1', () => resolve(true));
  }));
  if (live.process.pid) process.kill(live.process.pid, 'SIGKILL');
  const listening = await bound;
  const answer = await shown.webContents.executeJavaScript("fetch('/api/app/overview').then(() => 'answered', () => 'refused')");
  await new Promise<void>(resolve => standIn.close(() => resolve()));
  return { gone: live.gone === true, listening, answer, reached: seen.length, tokenSent: seen.some(item => item.token), requests: seen };
}

/** CI only: proves the packaged app starts acp and shows the web app. */
async function smoke() {
  const shown = window ?? openWindow();
  // A page blocked by the Content Security Policy says so in the console.
  const blocked: string[] = [];
  shown.webContents.on('console-message', details => { if (/Content Security Policy/i.test(details.message)) blocked.push(details.message); });
  shown.webContents.reload();
  await new Promise<void>(resolve => shown.webContents.once('did-finish-load', () => resolve()));
  const text = await drawnText(shown);
  const title = await shown.webContents.executeJavaScript('document.title');
  const hasNode = await shown.webContents.executeJavaScript("typeof require !== 'undefined' || typeof process !== 'undefined'");
  const desktop = await shown.webContents.executeJavaScript('JSON.stringify(window.acpDesktop)');
  // Which agents acp found with the PATH the app gave it.
  const agents = await fetch(`${server?.origin}/api/app/agents`, { headers: { Authorization: `Bearer ${server?.token}` } }).then(response => response.json() as Promise<{ agents?: Array<{ id: string; installed: boolean }> }>).then(body => body.agents?.filter(agent => agent.installed).map(agent => agent.id) ?? null, () => null);
  const overview = await fetch(`${server?.origin}/api/app/overview`, {headers:{Authorization:`Bearer ${server?.token}`}}).then(response=>response.json()) as {project?:{root?:string;problem?:string}};
  const shot = process.env.ACP_DESKTOP_SMOKE_SHOT;
  // The screenshot is evidence for people, not a check: a GPU-less runner can fail to capture.
  if (shot) await shown.webContents.capturePage().then(image => fs.writeFileSync(shot, image.toPNG()), error => console.warn(`No screenshot: ${error instanceof Error ? error.message : String(error)}`));
  console.log(`ACP_DESKTOP_SMOKE ${JSON.stringify({ url: shown.webContents.getURL().split('#')[0], title, text, cspBlocked: blocked, nodeInPage: hasNode, agentsFound: agents, project: overview.project, acpDesktop: desktop, platform: process.platform, arch: process.arch })}`);
  if (hasNode) throw new Error('The page can reach Node');
  if (blocked.length) throw new Error('The Content Security Policy blocked part of the page');
  if (!text) throw new Error('The web app drew nothing');
  if (!overview.project?.root) throw new Error(overview.project?.problem ?? 'The app could not read its project');
  if (/Connect to acp|Instance access token/.test(text)) throw new Error('Desktop reload lost authenticated access');
  const second = process.env.ACP_DESKTOP_SMOKE_SWITCH;
  if (second) console.log(`ACP_DESKTOP_SMOKE_SWITCH ${JSON.stringify(await smokeSwitch(shown, second))}`);
  console.log(`ACP_DESKTOP_SMOKE_CRASH ${JSON.stringify(await smokeCrash(shown))}`);
  await stopServer();
  app.exit(0);
}

function fail(error: unknown) {
  console.error(error);
  if (SMOKE) return app.exit(1);
  dialog.showErrorBox('acp could not start', error instanceof Error ? error.message : String(error));
  app.exit(1);
}

let quitting = false;
app.on('before-quit', event => {
  if (quitting || !server) return;
  event.preventDefault();
  quitting = true;
  void stopServer().finally(() => app.quit());
});

app.on('window-all-closed', () => {
  // macOS apps stay open without windows; the Dock icon brings one back.
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (!window && server) openWindow();
});
