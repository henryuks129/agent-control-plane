// The public keys an update list must be signed with, by id. The id is
// named in acp-update.json, so a key can be replaced: ship the new key
// beside the old one, keep signing with the old one until copies have
// taken that release, then sign with the new one and later drop the old one
// (docs/guides/updates.md, "Change the key").
//
// Empty until the owner makes the signing key (docs/guides/updates.md).
// With no key here the app checks nothing and never updates itself.

/** Each value is a raw 32-byte Ed25519 public key in base64. */
export const UPDATE_KEYS: Readonly<Record<string, string>> = Object.freeze({});

/** Where the latest release's update list is published (ADR-0010, Updates). */
export const UPDATE_FEED = 'https://github.com/henryuks129/agent-control-plane/releases';
