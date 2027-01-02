# ADR-0010 — The desktop app

**Status:** Proposed
**Deciders:** henryuks (maintainer)

## Context

ADR-0008 §5 chose Electron for the desktop app on macOS, Windows and Linux.
The web app (`web/`, React + Vite) is served by acp's own server (`acp ui`).
The desktop app must wrap that same client: no second interface and no
second copy of the state. The design hand-off (step 10) adds: the native
package owns the titlebar, menu and window dragging, and the page gets no
Node integration and no filesystem access.

Apple silicon is the main Mac target: Homebrew and GitHub's hosted runners
are dropping Intel Macs. Intel Macs stay supported while that is still
possible. Windows on Arm and Linux on Arm count as fully supported too.

## Decision

### 1. Packages

- `desktop/` is its own npm package with its own lockfile. The CLI, the
  Docker image and a root `npm ci` never download Electron.
- **Electron 45** (MIT) is the runtime. It ships Node 24, and acp's
  `node:sqlite` works in it (checked on macOS with Electron 45.6.1, Node
  24.23), so no separate Node runtime is bundled.
- **electron-builder 26** (MIT) makes every installer from one config: dmg
  and zip on macOS, an NSIS installer on Windows, AppImage and deb on Linux.
  The same tool handles notarisation, Windows signing and updates later.
  Rejected: Electron Forge (no built-in AppImage maker), and
  `@electron/packager` plus our own scripts for each format (more code to
  keep, and no AppImage or NSIS).

### 2. How the app starts acp's server

- The app bundles acp's built CLI (`dist/src`), the built web app
  (`web/dist`) and `package.json`. acp has no runtime dependencies, so
  nothing else is copied.
- The main process starts `acp ui` with Electron's
  [`utilityProcess`](https://www.electronjs.org/docs/latest/api/utility-process),
  which runs Node inside Electron's own binary. It is a child of the app and
  ends with it.
- acp starts its session workers with `process.execPath`. Inside the app
  that path is the Electron binary, so acp adds `ELECTRON_RUN_AS_NODE=1` for
  the worker, and every acp process removes that variable from its own
  environment as soon as it starts. The agents acp launches (some of which
  are Electron apps themselves) never inherit it.
- **The project:** acp's server works on the folder it runs in. On first
  start the app asks for a project folder; `File > Open Project…` changes
  it, and the last few are remembered. Changing project restarts the server
  in the new folder. One window and one project at a time for now.
- **Where data lives:** acp's own state stays exactly where the CLI keeps
  it (the project's `.data/`, or `ACP_DATA_DIR`), so the terminal and the
  app see the same sessions, tasks and memory. Only the app's own
  preferences (recent projects, window size) go in Electron's per-user
  folder:

  | OS | App preferences | App logs |
  |---|---|---|
  | macOS | `~/Library/Application Support/acp` | `~/Library/Logs/acp` |
  | Windows | `%APPDATA%\acp` | `%APPDATA%\acp\logs` |
  | Linux | `$XDG_CONFIG_HOME/acp` (`~/.config/acp`) | `~/.config/acp/logs` |

- **The port:** the app asks the system for a free port on `127.0.0.1`
  each time it starts the server, and passes it as `ACP_UI_PORT`. It never
  takes 4317, so an `acp ui` started in a terminal keeps its port. The
  server is bound to `127.0.0.1` only.
- **Ready:** the app waits for `/healthz` to answer (20 seconds at most).
  If the server exits or never answers, the window shows what happened and
  where the log is, with a button to try again.
- **The agents' PATH:** an app started from the Dock, Start menu or a
  desktop launcher does not get the terminal's PATH. On macOS it gets only
  `/usr/bin:/bin:/usr/sbin:/sbin`, so Claude Code in `/opt/homebrew/bin`, or
  Codex installed with npm under nvm, would look missing. On macOS and
  Linux the app reads the PATH from the user's login shell once (with a
  time limit) and gives it to the server. acp itself also adds the usual
  install folders that exist and are missing (`/opt/homebrew/bin`,
  `/usr/local/bin`, `~/.local/bin`, Linuxbrew, the npm global folder on
  Windows and others), after the user's own entries, so their order always
  wins. That also helps `acp ui` started by a service manager.
- The app sees exactly the PATH a new terminal window sees. A tool
  installed only under a Node version that is not nvm's default is not
  found, in a new terminal or in the app.
- **Electron fuses:** `NODE_OPTIONS` and the inspect flags are turned off
  in the packaged app; running the binary as Node stays on, because acp's
  session workers need it; the app loads only from its checked asar
  archive. Cookie encryption stays off until the Mac build is signed: its
  key lives in the Keychain, which ties access to the app's signature, and
  an unsigned build's signature changes with every build (the app hung on
  quit waiting for Keychain access). It is turned on with signing.
- **Shutdown:** quitting asks the server to stop, and ends it after five
  seconds if it has not. Session workers keep running, as they do when a
  terminal `acp ui` stops; the server picks them up next time.

### 3. The window

- The window loads `http://127.0.0.1:<port>/`: the same page a browser
  gets.
- `contextIsolation`, `sandbox` and `webSecurity` on; `nodeIntegration`,
  `nodeIntegrationInWorker`, `webviewTag` and remote modules off.
- The preload exposes one frozen object, `window.acpDesktop`, with the
  platform name and nothing that reaches files, processes or arbitrary
  messages. Nothing in the web app depends on it.
- **Navigation:** only acp's own origin. Any other `http`/`https` link
  opens in the user's browser; every other scheme is refused. New windows
  are never created by the page. `<webview>` is refused.
- **Permissions:** every permission request (camera, notifications,
  location and the rest) is refused until a feature needs one and this ADR
  says so. Granted so far:
  - **Microphone**, for voice input: only sound, only to acp's own page in
    the app's window. A request that also wants the camera is refused.
    macOS asks the person first; the recording stays on the computer
    (`docs/guides/voice.md`).
- **Content Security Policy** on every answer from acp's origin:
  `default-src 'self'`, scripts only from `'self'` plus the hashes of the
  page's own inline scripts (worked out from the bundled `index.html` when
  the app starts), `object-src 'none'`, `base-uri 'none'`,
  `frame-ancestors 'none'`, `form-action 'self'`. No remote code is ever
  loaded.
- **Titlebar and menu:** the native titlebar on every OS for now, so the
  shared web client needs no drag regions. A hidden macOS titlebar can come
  later, once the client marks its draggable areas.
  - macOS: the app menu (About, Hide, Quit), File, Edit, View, Window,
    Help.
  - Windows and Linux: File, Edit, View, Help in the window's menu bar.
  - Developer tools only in development builds.
- **One instance:** a second launch focuses the window that is already
  open.

### 4. Platforms and architectures

| OS | Arch | Formats | Built in CI on | Tests run on |
|---|---|---|---|---|
| macOS | arm64 (main) | dmg, zip | `macos-15` (Apple silicon) | `macos-15` |
| macOS | x64 (Intel) | dmg, zip | `macos-15-intel` | `macos-15-intel` |
| Windows | x64 | NSIS installer | `windows-2025` | `windows-2025` |
| Windows | arm64 | NSIS installer | `windows-11-arm` | `windows-11-arm` |
| Linux | x64 | AppImage, deb | `ubuntu-24.04` | `ubuntu-24.04` |
| Linux | arm64 | AppImage, deb | `ubuntu-24.04-arm` | `ubuntu-24.04-arm` |

**Ubuntu 24.04 and later** stop unprivileged user namespaces, which
Chromium's sandbox uses. The deb installs an AppArmor profile for acp, so
it works as installed. The AppImage has no installer to add one; on those
systems it needs the profile added by hand until a fix is chosen (open
question). The app is never started with `--no-sandbox`.

Each build runs on its own architecture, so its smoke test starts the real
app on that machine. Pull requests build unsigned artifacts and upload them
to the workflow run; nothing is released from a pull request. When GitHub
retires its Intel macOS runners, Intel builds move to cross-building on
Apple silicon (possible because acp has no native modules) and lose their
CI smoke test.

### 5. Signing and notarisation (later, when the accounts exist)

- **macOS:** a Developer ID Application certificate, the hardened runtime
  with only the entitlements for Electron (`allow-jit`) and voice input
  (`device.audio-input`), and notarisation
  with an App Store Connect API key. Cookie encryption (an Electron fuse)
  is turned on at the same time. Unsigned Mac builds open only after
  right-click → Open (or `xattr -d com.apple.quarantine`).
- **Windows:** a code-signing certificate (or a cloud signing service) so
  SmartScreen does not warn. Unsigned builds show "Windows protected your
  PC" until then.
- **Linux:** AppImage and deb need no signing. A signed apt repository can
  come later.
- Signing secrets live only in a release workflow that runs from `main`.
  Pull request builds never receive them.

### 6. Updates (later)

electron-builder's updater, reading GitHub Releases. It stays off until Mac
builds are signed (macOS refuses to update an unsigned app). Before it is
turned on: an update only downloads after the person agrees, and the app
says what changed. deb users update through their package manager.

## Consequences

- One client for browser and desktop; a fix to `web/` reaches both.
- The app is large (about 100 MB download, 250+ MB installed), the price of
  Electron.
- acp's process code knows it may run inside Electron (one environment
  variable), and acp widens PATH for every command.
- Until the signing accounts exist, macOS and Windows warn when the app is
  first opened.
