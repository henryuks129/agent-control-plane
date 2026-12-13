// Small rules for the main process's lifecycle, kept here so they are tested
// without Electron.

/**
 * Runs tasks one after another. Opening a project stops one server and
 * starts another; two opens at once (Restart clicked twice, or Open Recent
 * during a start) would leave a server nobody stops and a window on an
 * origin the security checks no longer name.
 */
export function oneAtATime() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = last.then(task, task);
    last = next.catch(() => undefined);
    return next;
  };
}

/** On Windows and Linux the menu lives in a window: with none, the app would run with nothing to show. */
export function quitWithoutWindow(platform: NodeJS.Platform, hasWindow: boolean): boolean {
  return platform !== 'darwin' && !hasWindow;
}
