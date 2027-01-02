// The window and the security settings of the page inside it.

/** Settings the page runs with: no Node, no filesystem, a sandbox, one small preload. */
export function secureWebPreferences(preload: string) {
  return {
    preload,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    webviewTag: false,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    spellcheck: true,
  };
}

/**
 * The native titlebar on every OS (ADR-0010 §3): the shared web client has
 * no drag regions, so a hidden titlebar would leave nothing to drag by.
 */
/** `icon` is used on Linux only: macOS and Windows take the icon from the app itself. */
export function windowOptions(platform: NodeJS.Platform, preload: string, icon?: string) {
  return {
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    title: 'acp',
    show: false,
    frame: true,
    titleBarStyle: 'default' as const,
    // The app's dark background, so the window is not white while it loads.
    backgroundColor: '#111113',
    autoHideMenuBar: false,
    ...(platform === 'darwin' ? { tabbingIdentifier: 'acp' } : {}),
    ...(platform === 'linux' && icon ? { icon } : {}),
    webPreferences: secureWebPreferences(preload),
  };
}
