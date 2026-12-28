# The update signing key

The desktop app installs an update only if its list, `acp-update.json`, is
signed with a key built into the app (ADR-0010, §6). The maintainer makes
that key once and keeps the private half. Nobody else needs it.

## Make the key

In a copy of this repository on your own computer, with Node installed:

```bash
node desktop/scripts/update-key.mjs ~/acp-update-key.pem
```

It writes the private key to `~/acp-update-key.pem`, readable only by you,
and prints the public key: 44 characters ending in `=`. It never replaces a
file that is already there. (The `openssl` that comes with macOS cannot make
this kind of key, so the script uses Node's own.)

Choose a key id: lowercase letters, digits and dashes, such as `acp-2027`.

## Give the release job the private key

Do this before the first release that should carry updates. Once it signs
the list, the release job is to stop with a message if the secret or the
variable is missing,
so either add both first or decide to release without in-app updates.

1. In GitHub, open the repository's Settings › Secrets and variables ›
   Actions, and choose New repository secret.
2. Name it `ACP_UPDATE_SIGNING_KEY`. Paste the whole of `~/acp-update-key.pem`,
   including the BEGIN and END lines.
3. Add a repository variable (the Variables tab) named `ACP_UPDATE_KEY_ID`
   with the key id.

Only the release job reads the secret. It is never given to pull requests.

## Build the public key into the app

In `desktop/src/core/update/keys.ts`, add the key id and the public key:

```ts
export const UPDATE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'acp-2027': '<the 44 characters>',
});
```

Open a pull request with that change. Apps built from it accept updates
signed with this key. Apps already installed without a key do not update
themselves; their users install the next version once by hand.

## Keep the private key safe

- Keep `~/acp-update-key.pem` offline, in a password manager or on an
  encrypted disk. Delete any other copy.
- Never commit it, paste it into an issue or a chat, or put it in a file
  in the repository.
- If it may have leaked, change it at once (below, "If the key leaked"). A
  leaked key lets someone sign an update, but they would also need to
  publish it in this repository's releases.

## Change the key

An installed app trusts only the keys built into it. A list signed with a
new key that an app does not know is refused before it can download the
build that knows that key. So a change goes in two steps, with a bridge
between them:

1. Make the new key (`update-key.mjs`, as above) and add its public half
   to `UPDATE_KEYS` beside the old one, under a new id. Release that
   version still signed with the **old** key. Every copy that updates
   to it now trusts both keys.
2. Keep signing with the old key for a while, so the copies people open
   only now and then catch up. The app checks at start and every six
   hours; three months is a fair bridge.
3. Switch the release job to the new key: the `ACP_UPDATE_SIGNING_KEY`
   secret and the `ACP_UPDATE_KEY_ID` variable.
4. In a later release, take the old key out of `UPDATE_KEYS`.

A copy that was not opened during the bridge still knows only the old key.
It refuses the new lists, stays as it is, and says to download acp once
from its releases page. After that one install it updates in the app again.

### If the key leaked

Skip the bridge: release a version that holds only the new key, signed
with the new key, and switch the release job at once. A leaked key can
sign lists that copies holding it would accept. Every installed copy then
has to be installed once by hand from the releases page, and the release
notes should say so.

## What the release job must do

The release job (`.github/workflows/release.yml`) makes a draft release
with the installers and their checksums, but it does not sign an update
list yet. Until that step is added, no release carries `acp-update.json`,
and installed copies find no update. The step must, after the job gathers
the installers, run:

```bash
node desktop/scripts/update-manifest.mjs <folder> <version> "$ACP_UPDATE_KEY_ID"
```

with `ACP_UPDATE_SIGNING_KEY` in its environment. This writes
`acp-update.json` and `acp-update.json.sig` beside the installers, and the
release must upload them with the rest.
