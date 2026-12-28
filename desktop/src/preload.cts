// The only code that runs beside the page with any Electron access. It
// gives the page one frozen, read-only fact and nothing that reaches files,
// processes or messages to the main process. The web app works the same in
// a browser, where this object does not exist.
//
// CommonJS, because a sandboxed preload cannot be an ES module.
import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('acpDesktop', Object.freeze({ platform: process.platform }));
