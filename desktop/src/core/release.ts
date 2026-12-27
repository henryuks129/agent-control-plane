// The release-exposure check: what a built app carries and how its Electron
// switches are set, read from the files themselves rather than from the
// build config. scripts/check-release.mjs runs it on every desktop build in
// CI. Node built-ins only, so the check cannot be weakened by a package.

/** Electron's fuse wire marker (the same in every Electron since 12). */
const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');

/** The order of Electron's version 1 fuse wire. */
const FUSES = [
  'runAsNode',
  'enableCookieEncryption',
  'enableNodeOptionsEnvironmentVariable',
  'enableNodeCliInspectArguments',
  'enableEmbeddedAsarIntegrityValidation',
  'onlyLoadAppFromAsar',
  'loadBrowserProcessSpecificV8Snapshot',
  'grantFileProtocolExtraPrivileges',
] as const;

type FuseState = 'on' | 'off' | 'removed';
export type FuseWire = Partial<Record<(typeof FUSES)[number], FuseState>>;

/**
 * What every release must have. Running the binary as Node, NODE_OPTIONS and
 * --inspect would let anyone who can start the app run their own code with
 * its signature and permissions; the archive check stops its code being
 * swapped. Cookie encryption waits for signing (ADR-0010 §5).
 */
const REQUIRED: FuseWire = {
  runAsNode: 'off',
  enableNodeOptionsEnvironmentVariable: 'off',
  enableNodeCliInspectArguments: 'off',
  enableEmbeddedAsarIntegrityValidation: 'on',
  onlyLoadAppFromAsar: 'on',
  grantFileProtocolExtraPrivileges: 'off',
};

/** Every fuse wire in the binary: a universal Mac binary has one per slice. */
export function readFuseWires(binary: Buffer): FuseWire[] {
  const wires: FuseWire[] = [];
  for (let at = binary.indexOf(SENTINEL); at >= 0; at = binary.indexOf(SENTINEL, at + 1)) {
    const version = binary[at + SENTINEL.length];
    const length = binary[at + SENTINEL.length + 1];
    if (version !== 1) throw new Error(`Unknown Electron fuse wire version ${version}`);
    const wire: FuseWire = {};
    FUSES.slice(0, length).forEach((name, index) => {
      const state = binary[at + SENTINEL.length + 2 + index];
      wire[name] = state === 0x31 ? 'on' : state === 0x30 ? 'off' : 'removed';
    });
    wires.push(wire);
  }
  if (!wires.length) throw new Error('No Electron fuse wire found in this binary');
  return wires;
}

export function fuseProblems(wires: FuseWire[]): string[] {
  const problems = new Set<string>();
  for (const wire of wires) {
    for (const [name, wanted] of Object.entries(REQUIRED)) {
      const actual = wire[name as keyof FuseWire];
      if (actual === undefined || actual === 'removed') { if (wanted === 'on') problems.add(`Fuse ${name} is missing from this Electron`); continue; }
      if (actual !== wanted) problems.add(`Fuse ${name} is ${actual}; releases need it ${wanted}`);
    }
  }
  return [...problems];
}

export interface Entry { path: string; data: Buffer }

interface AsarNode { files?: Record<string, AsarNode>; size?: number; offset?: string; unpacked?: boolean; link?: string }

/** Lists an asar archive and reads each packed file (unpacked files live beside it). */
export function asarEntries(archive: Buffer): Entry[] {
  const pickleSize = archive.readUInt32LE(4);
  const jsonSize = archive.readUInt32LE(12);
  const header = JSON.parse(archive.subarray(16, 16 + jsonSize).toString('utf8')) as AsarNode;
  const base = 8 + pickleSize;
  const entries: Entry[] = [];
  const walk = (node: AsarNode, prefix: string) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const full = prefix ? `${prefix}/${name}` : name;
      if (child.files) walk(child, full);
      else if (child.link !== undefined) entries.push({ path: full, data: Buffer.alloc(0) });
      else if (child.unpacked) entries.push({ path: full, data: Buffer.alloc(0) });
      else {
        const start = base + Number(child.offset ?? 0);
        entries.push({ path: full, data: archive.subarray(start, start + (child.size ?? 0)) });
      }
    }
  };
  walk(header, '');
  return entries;
}

/** Files that must never ship, by name. */
const FORBIDDEN: Array<[RegExp, string]> = [
  [/\.map$/i, 'a source map'],
  [/(?<!\.d)\.(ts|tsx|mts|cts)$/i, 'source code'],
  [/(^|\/)\.env(\.[^/]*)?$/i, 'an environment file'],
  [/\.(pem|key|p12|pfx|keystore|jks|mobileprovision|provisionprofile)$/i, 'a key or certificate'],
  [/(^|\/)\.(npmrc|netrc|git-credentials)$/i, 'a credentials file'],
  [/(^|\/)\.git(\/|$)/, 'Git data'],
  [/(^|\/)\.acp\/local(\/|$)/, "acp's private local files"],
  [/(^|\/)\.data(\/|$)|\.sqlite(-wal|-shm)?$|(^|\/)api-token$/i, "acp's local data"],
];

/** Secrets by content, for the text a release carries. */
const SECRETS: Array<[RegExp, string]> = [
  [/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/, 'a private key'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'a GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}\b/, 'a GitHub token'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, 'an AWS access key'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/, 'an API key'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/, 'a Slack token'],
];

/** Always text, so read even with a NUL byte in them. */
const TEXT = /\.(js|cjs|mjs|json|html|css|md|txt|svg|yml|yaml)$/i;

/** Everything wrong with these files; the report names files and kinds, never a secret's value. */
export function exposureProblems(entries: Entry[]): string[] {
  const problems: string[] = [];
  for (const entry of entries) {
    const named = FORBIDDEN.find(([pattern]) => pattern.test(entry.path));
    if (named) { problems.push(`${entry.path}: ${named[1]} must not ship`); continue; }
    // Every text file, whatever its name (a skill's LICENSE has no
    // extension). A file with a NUL byte is binary, such as an image or a
    // font, whose bytes would only give false matches.
    if (entry.data.includes(0) && !TEXT.test(entry.path)) continue;
    const text = entry.data.toString('utf8');
    const secret = SECRETS.find(([pattern]) => pattern.test(text));
    if (secret) problems.push(`${entry.path}: contains ${secret[1]}`);
  }
  return problems;
}
