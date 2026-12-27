# The desktop app

acp in its own window, with acp's server running inside it. This guide
covers installing it, opening it the first time, and what to do when
something is missing. The last part is for the maintainer: publishing a
release.

## Before you start

The app runs the tools already on your computer. Install these first:

- **Git.** macOS: run `xcode-select --install` in Terminal. Windows:
  [git-scm.com](https://git-scm.com/downloads). Linux: your package manager
  (the `.deb` brings Git with it).
- **At least one coding agent**, signed in once in its own app or terminal.
  [agents.md](agents.md) lists them; [free-models.md](free-models.md) has
  free ones.
- **A project folder** that is a Git repository with at least one commit.
  For a new folder:

  ```bash
  git init && git add -A && git commit -m "Start"
  ```

  This commits every file in the folder, so take out passwords and keys, or
  list them in `.gitignore`, first.

## Which file

| Your computer | File | How to check |
|---|---|---|
| Mac, Apple silicon (M1 or later) | `acp-mac-apple-silicon.dmg` | Apple menu, About This Mac: "Chip: Apple" |
| Mac, Intel | `acp-mac-intel.dmg` | Apple menu, About This Mac: "Processor: Intel" |
| Windows, Intel or AMD | `acp-windows-x64.exe` | Settings, System, About, System type: x64 |
| Windows on Arm | `acp-windows-arm64.exe` | The same place says ARM |
| Debian or Ubuntu | `acp-linux-x64.deb` or `acp-linux-arm64.deb` | `uname -m`: `x86_64` is x64, `aarch64` is Arm64 |
| Other Linux | `acp-linux-x64.AppImage` or `acp-linux-arm64.AppImage` | The same |

The Mac app needs macOS 13 or later. All files are on the
[latest release](https://github.com/henryuks129/agent-control-plane/releases/latest).

To check that a file arrived whole, compare its SHA-256 with the line for it
in `SHA256SUMS.txt` on the same release:

- macOS: `shasum -a 256 acp-mac-apple-silicon.dmg`
- Windows: `certutil -hashfile acp-windows-x64.exe SHA256`
- Linux: `sha256sum acp-linux-x64.deb`

This finds a broken download. It does not prove who made the file, because
the checksums come from the same place.

## Open it the first time

acp is not signed by a developer Apple or Microsoft knows, so they warn you.
The warning means "we cannot tell who made this", not "this is harmful".
Continue only with a file from the project's own release page. The steps
below allow this one app and leave your computer's protection on.

### macOS

1. Open the `.dmg` and drag acp to **Applications**.
2. Open acp. macOS says it could not check the app. Choose **Done**, not
   Move to Trash.
3. Open **System Settings**, then **Privacy & Security**. Scroll down to
   Security and choose **Open Anyway** next to acp. The button stays for
   about an hour after you tried to open the app; open acp again to bring it
   back.
4. Enter your password and choose to open it.

macOS asks once for each version you download. A Mac managed by a company or
school may not offer the button.

If macOS says the app is **damaged**, delete it and download it again. There
is no safe way past that message. If it comes back, please
[report it](https://github.com/henryuks129/agent-control-plane/issues/new).

### Windows

1. Open the `.exe`. Your browser may first ask whether to keep the file.
2. If Windows shows **Windows protected your PC**, choose **More info**, then
   **Run anyway**.
3. Follow the installer. It installs for your account only.

**Smart App Control** (Windows 11) can block unsigned apps, and it has no way
to allow a single one. To see whether it is on, open Windows Security, then
App & browser control. Leave it on, and
[run acp in Docker](docker.md) instead.

### Linux

- **Debian and Ubuntu:** in the folder with the file, run
  `sudo apt install ./acp-linux-x64.deb`, then start acp from your
  applications or with `acp`.
- **Elsewhere:** run `chmod +x acp-linux-x64.AppImage`, then
  `./acp-linux-x64.AppImage`. If it says FUSE is missing, install your
  system's FUSE 2 package.

On Ubuntu 24.04 and later use the `.deb`. Ubuntu limits a feature the app's
sandbox needs. The `.deb` adds a rule for acp alone; the AppImage cannot.

## When something is missing

| What you see | Why, and what to do |
|---|---|
| "That folder isn't a Git project" | The folder is not a repository, or Git is not installed. Run `git --version` in a terminal. If that fails, install Git and open acp again. Otherwise choose another folder with File, Open Project, or make this one a repository (above). |
| A new thread fails with `ambiguous argument 'HEAD'` | The repository has no commit yet. Make one, then try again. |
| "No agents found", or one you have is missing | acp looks where a new terminal window looks, and in the usual install folders. If the agent starts in a new terminal, quit acp and open it again. If it does not, install it or fix its PATH first. |
| Nothing opens on a Mac after you cancelled the folder question | acp is running without a window. Choose File, Open Project in the menu bar. |
| "acp's server could not start" | Choose Show Log. Try Again starts it once more. |

`acp start` in a terminal, or acp in Docker, can keep running: they use port
4317 and the app picks a free port of its own. `acp start` and the app show
the same threads when they are open on the same project; Docker keeps its own.

## What signing would take

Signing removes most of these steps. It is not set up yet, because it costs
money and needs a verified identity.

- **macOS:** Apple's developer programme costs US$99 a year. Each release is
  then signed and sent to Apple for an automatic check (notarisation). After
  that the app opens with a normal "downloaded from the internet" question.
- **Windows:** a certificate or a signing service; Microsoft's own starts at
  about US$10 a month. A new signed app can still show the warning until
  enough people have installed it.
- **Linux:** nothing to buy.

## Publish a release

For the maintainer. A release holds what is on `main`.

1. Check the version in `desktop/package.json`. For any release after the
   first, raise it there, in `package.json` and in `src/cli/main.ts` through
   a pull request.
2. Merge `dev` into `main`.
3. On GitHub, open **Actions**, **Release**, **Run workflow**, and choose the
   branch `main`; it refuses any other. It builds, checks and starts the app
   on all six systems, makes a draft, then downloads the draft's files and
   compares them with what was built. A run that fails removes its own draft.
4. **Wait until the run is green.** Its summary names the draft and the
   commit. Then open **Releases** and that draft: its title is `acp` and the
   version. While the title starts with **NOT READY**, or if the run failed,
   do not publish it; delete it if it is still there. Otherwise download the file for your computer and try it with the
   steps above.
5. Choose **Publish release**, with "Set as the latest release" on and
   "pre-release" off: the landing page links to the latest release. This also
   makes the version's tag, so do not make that tag yourself while a draft
   waits. The workflow starts again for the tag, sees that the version is
   published and stops.
6. The first time only: turn on the downloads on the landing page and deploy
   it. Do this after step 5, never before: until a release is published, every
   download link is a dead link, and a draft does not count.

If a draft is wrong, delete it and run the workflow again. Delete it first:
the workflow finds an earlier draft only at the end, after all six builds,
because only its last job is allowed to see drafts.

**If a job never starts.** GitHub sometimes has no Apple silicon Mac free. It
gives up on the waiting job after about 15 minutes, and no setting in the
workflow makes it wait longer. The run then fails with "The job was not
acquired by Runner" and makes no draft. Open the run and choose **Re-run
jobs**, **Re-run failed jobs**: only the missing build runs again, the
finished ones are kept, and the draft is made once all six are there. Repeat
it if the Mac is still busy, within 14 days of the first try. It helps to
release while no pull request is being checked: a project gets at most five
Macs at once, and every check uses some.
