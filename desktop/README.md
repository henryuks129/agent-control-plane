# acp desktop app

The acp web app in a native window, with acp's own server running inside
the app. Why it is built this way: `docs/decisions/ADR-0010-desktop-app.md`.

## Run it while developing

From the repository root:

```bash
npm ci && npm run build
(cd desktop && npm ci && npm start)
```

The app asks for a project folder the first time. In development it runs
acp from the repository's own `dist/` and `web/dist`.

### Ubuntu 24.04 and later

Ubuntu restricts unprivileged user namespaces, which Chromium's sandbox
needs. Electron run from `desktop/node_modules` or from an unpacked build
has no AppArmor profile that allows them, so the app can exit before it asks
for a folder. Two ways to run it:

- **An AppArmor profile for that Electron binary** (Ubuntu's recommended
  route). It allows user namespaces for that one program and leaves the
  restriction on for everything else.
- **Turn the restriction off** until the next restart:
  `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. This
  weakens a protection for every program on the computer, so use it only on
  a machine you use for development. CI does this for its throwaway runner.

Do not use `--no-sandbox`: it turns off the protection that keeps pages
shown in the window away from your computer.

## Build the installers

```bash
(cd desktop && npm run dist -- --mac --arm64)     # or --mac --x64
(cd desktop && npm run dist -- --win --x64)       # or --win --arm64
(cd desktop && npm run dist -- --linux --x64)     # or --linux --arm64
```

They land in `desktop/release/`, unsigned. Build each one on its own
operating system: CI does this for every pull request (`.github/workflows/desktop.yml`).

## Check a build

```bash
(cd desktop && node scripts/smoke.mjs)
(cd desktop && node scripts/check-release.mjs)
```

The first starts the unpacked app in `release/` on this repository, checks
that the web app draws, that the page has no Node and that nothing was
blocked by the Content Security Policy, saves a screenshot and quits.

The second is the release-exposure check CI runs on every build. It reads
the built app's Electron fuses from the binary (running as Node, NODE_OPTIONS
and --inspect must be off; the archive must be checked and the only place
the app loads from) and every file it ships, and fails on source maps,
sources, keys, env files, Git data, acp's local state or secrets.

## Layout

- `src/main.ts`: the main process (server, window, menu, security).
- `src/preload.cts`: the only code beside the page; it exposes the platform name.
- `src/core/`: the rules that need no Electron, tested by the root `npm test`.
- `scripts/stage-acp.mjs`: copies acp's build and the web app into `acp/` for packaging.
- `electron-builder.yml`: installers, Electron fuses and per-OS settings.

## Recovering an interrupted approval

If ACP reports a partial or mixed application, it leaves the decision pending and refuses further writes to that thread. Inspect the affected project files and preserve any manual edits before recovery. Restore those files to the recorded pre-approval state to abandon the interrupted attempt, or to the fully reviewed result to complete it; then reopen Review so ACP can reconcile the pending record. ACP does not automatically roll back a mixed state because that could overwrite work done after the interruption.
