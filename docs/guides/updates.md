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

Do this before the first release. A release stops with a message if the
secret or the variable is missing, so either add both first or decide to
release without in-app updates.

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
- If it may have leaked, make a new key and ship its public half beside
  the old one. Sign with the new key from then on, and remove the old key
  in the release after. A leaked key lets someone sign an update, but they
  would also need to publish it in this repository's releases.

## What the release job does

After it gathers the installers, it runs:

```bash
node desktop/scripts/update-manifest.mjs <folder> <version> "$ACP_UPDATE_KEY_ID"
```

with `ACP_UPDATE_SIGNING_KEY` in its environment. This writes
`acp-update.json` and `acp-update.json.sig` beside the installers, and the
draft release uploads them with the rest.
