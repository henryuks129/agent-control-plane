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
  The same tool handles notarisation and Windows signing later; updates
  are the app's own (§6).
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
- **Permissions:** every permission request (camera, microphone,
  notifications, location and the rest) is refused until a feature needs
  one and this ADR says so.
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
  with only the entitlement Electron needs (`allow-jit`), and notarisation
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

### 6. Updates

The app updates itself, never through a browser, and without Apple or
Windows certificates. electron-builder's updater is not used: on macOS it
refuses an unsigned app.

- **What makes an update trustworthy.** Each release carries
  `acp-update.json`, which lists every installer with its size and
  SHA-256, and `acp-update.json.sig`, an Ed25519 signature over that file's
  exact bytes. The public keys are built into the app
  (`desktop/src/core/update/keys.ts`). The app refuses a list signed with
  any other key, a version that is not newer than its own, and a download
  whose size or hash does not match. The private key is held by the
  maintainer and used only by the release job (docs/guides/updates.md).
  The list names its key, so a key can be replaced. A change ships the new
  key beside the old one and keeps signing with the old one for a bridge
  period, since an app refuses a list signed with a key it does not know.
  A copy that misses the bridge is told, in a dialog once each run even
  when nobody asked, to install acp once by hand.
- **Checked twice.** The download is checked when it ends. Just before
  each install step, the app checks the list's signature again, and the
  installer's size and hash against it. On a Mac it also checks that the
  unpacked app still has the digest taken when it was unpacked.
- **Where it comes from.** The list is read from the latest release. The
  installer comes from that version's own release, so a release published
  in between cannot mix two versions.
- **How each system installs it.**
  - macOS: the app downloads the release's .zip itself. A file the app
    downloads carries no quarantine mark, so Gatekeeper does not stop it.
    Every update is downloaded, checked and unpacked in a new folder that
    only this user can change, so what is started is what was checked.
    The app checks that the unpacked bundle is acp at that version, and
    copies it beside the installed app, so the swap is two renames on one
    disk and a copy that runs out of room fails while acp still runs. A
    detached script then waits for the app to quit, swaps the bundles and
    opens the new app. It keeps the old app until the new app writes back a
    one-time value the old one left for it (a running process is no proof:
    agent workers run from the same path), and puts the old one back if
    the swap fails or the value never comes. Links in the bundle may not
    point outside it.
    It refuses a translocated app (one opened from Downloads) and a folder
    it cannot write to.
  - Windows: the NSIS installer runs with `/S --force-run`. It installs
    over the app and starts it again.
  - Linux: an AppImage is downloaded and checked in that private folder,
    then put in place of itself: a rename on one disk, or a copy checked
    again and then renamed across disks. It refuses a folder that other
    people can change files in.
    A .deb is installed through `pkexec`, so the system asks for the
    password. As root, the file is first copied into a folder only root can
    write in and checked there against the signed hash, and that copy is
    what `dpkg -i` installs. An inherited `APPIMAGE` variable does not make
    the .deb install look like an AppImage. Other installs say they cannot update themselves.
- **What comes back.** Before quitting, the app saves the project, the page
  and the page's own `acp-` storage, drafts included (the page's origin
  changes with the server's port). The snapshot goes through the same
  queue as a project switch, so its project and page belong together. The
  next start restores them, and the file is removed only once the new page
  has taken it, so a start that fails can try again. A saved file older
  than ten minutes is ignored.
- **Agents first.** An update downloads at any time but installs only
  while no agent works, on every system: the Windows installer ends every
  `acp.exe` of the user, workers included, and on macOS and Linux a
  worker would go on running from files the update replaces. Workers of
  every project are read from the system's process list (the app's binary
  with `--acp-session-worker`); a list that cannot be read counts as
  busy. Just before installing, the app holds its server, so no turn or
  queued message starts, then looks once more; the hold lasts until the
  restart, and is let go if it must wait. While it waits, the dialog and
  the menu say "installs when your agents finish". The person can stop
  the named agents and install at once; the app never does that on its
  own.
- **When.** The app checks 20 seconds after it starts, then every six
  hours. It only asks: nothing downloads until the person chooses Install
  and Restart. The menu has Check for Updates…. A build with no key
  built in never checks on its own.

## Consequences

- One client for browser and desktop; a fix to `web/` reaches both.
- The app is large (about 100 MB download, 250+ MB installed), the price of
  Electron.
- acp's process code knows it may run inside Electron (one environment
  variable), and acp widens PATH for every command.
- Until the signing accounts exist, macOS and Windows warn when the app is
  first opened.
