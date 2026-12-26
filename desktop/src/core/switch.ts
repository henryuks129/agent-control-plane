/**
 * The order of a project switch. The old page is unloaded before the new
 * server becomes current: the new one may reuse the old port, and the
 * page's requests would then carry the new server's token and reach the
 * new project.
 */
export async function replaceServer(steps: { stop(): Promise<void>; unload(): Promise<void>; start(): Promise<void> }, hasPage: boolean): Promise<void> {
  await steps.stop();
  if (hasPage) await steps.unload();
  await steps.start();
}
