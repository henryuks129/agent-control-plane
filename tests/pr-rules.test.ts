import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

// Tests run from dist/tests/, so the script is two folders up. The script is
// CommonJS because the workflows load it with require() inside github-script.
const require = createRequire(import.meta.url);
const rules = require('../../.github/scripts/pr-rules.cjs');
const repoFile = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse('2030-01-10T00:00:00Z');

test('the team list must have entries and no duplicates', () => {
  assert.deepEqual([...rules.parseTeam('# note\ngithub:Alice\n\ngithub:bob\n')], ['alice', 'bob']);
  assert.throws(() => rules.parseTeam('# only comments\n'), /no entries/);
  assert.throws(() => rules.parseTeam('github:alice\ngithub:ALICE\n'), /duplicate/);
  assert.throws(() => rules.parseTeam('alice\n'), /malformed/);
});

test('the vouch list may be empty, and nobody is both vouched and denounced', () => {
  const empty = rules.parseVouched('# nobody yet\n');
  assert.equal(empty.vouched.size, 0);
  assert.equal(empty.denounced.size, 0);

  const list = rules.parseVouched('github:Carol\n-github:mallory opened 40 PRs in a day\n');
  assert.deepEqual([...list.vouched], ['carol']);
  assert.deepEqual([...list.denounced], ['mallory']);

  assert.throws(() => rules.parseVouched('github:carol\n-github:carol spam\n'), /both/);
  assert.throws(() => rules.parseVouched('github:\n'), /malformed/);
});

test('the checked-in lists parse', () => {
  const team = rules.parseTeam(repoFile('.github/TRIAGE_EXEMPTIONS.td'));
  assert.ok(team.has('henryuks129'));
  rules.parseVouched(repoFile('.github/VOUCHED.td'));
});

test('trust: write access or the team list first, then bots, then the vouch list', () => {
  const team = new Set(['alice']);
  const vouch = { vouched: new Set(['carol']), denounced: new Set(['mallory', 'dave']) };
  const trust = (login: string, permission = 'read') => rules.trustOf({ login, permission, team, vouch });

  assert.equal(trust('Alice'), 'team');
  assert.equal(trust('dave', 'write'), 'team');
  assert.equal(trust('dependabot[bot]'), 'bot');
  assert.equal(trust('mallory'), 'denounced');
  assert.equal(trust('carol'), 'vouched');
  assert.equal(trust('stranger'), 'unvouched');

  assert.equal(rules.vouchLabel('team'), 'vouch:trusted');
  assert.equal(rules.vouchLabel('bot'), 'vouch:trusted');
  assert.equal(rules.vouchLabel('vouched'), 'vouch:trusted');
  assert.equal(rules.vouchLabel('unvouched'), 'vouch:unvouched');
  assert.equal(rules.vouchLabel('denounced'), 'vouch:denounced');
});

test('size counts changed lines outside tests, unless only tests changed', () => {
  const files = [
    { filename: 'src/a.ts', additions: 20, deletions: 5 },
    { filename: 'tests/a.test.ts', additions: 400, deletions: 0 },
    { filename: 'web/src/b.spec.tsx', additions: 100, deletions: 0 },
  ];
  assert.deepEqual(rules.sizeOf(files), { lines: 25, testLines: 500, label: 'size:S' });
  assert.deepEqual(rules.sizeOf(files.slice(1)), { lines: 500, testLines: 500, label: 'size:XL' });
  assert.equal(rules.sizeOf([]).label, 'size:XS');

  const label = (lines: number) => rules.sizeLabel(lines);
  assert.deepEqual([9, 10, 29, 30, 99, 100, 499, 500, 999, 1000].map(label), [
    'size:XS', 'size:S', 'size:S', 'size:M', 'size:M', 'size:L', 'size:L', 'size:XL', 'size:XL', 'size:XXL',
  ]);
});

test('open PR limit applies only to people outside the team and vouch list', () => {
  assert.equal(rules.overOpenLimit('unvouched', 3), false);
  assert.equal(rules.overOpenLimit('unvouched', 4), true);
  assert.equal(rules.overOpenLimit('denounced', 4), true);
  for (const trust of ['team', 'vouched', 'bot']) assert.equal(rules.overOpenLimit(trust, 20), false);
});

test('conflict window: ask for a rebase, then close after 7 quiet days', () => {
  const pr = (over: object) => ({
    trust: 'unvouched', labels: [] as string[], mergeable: false, updatedAt: now - DAY, ...over,
  });
  const decide = (over: object) => rules.decideConflict(pr(over), now);

  assert.equal(decide({}), 'request-rebase');
  assert.equal(decide({ labels: ['needs-rebase'] }), 'skip');
  assert.equal(decide({ labels: ['needs-rebase'], updatedAt: now - 7 * DAY }), 'close');
  assert.equal(decide({ labels: ['needs-rebase'], mergeable: true }), 'clear');
  // GitHub has not worked out mergeability yet: decide nothing.
  assert.equal(decide({ mergeable: null }), 'skip');
  assert.equal(decide({ labels: ['needs-rebase'], mergeable: null, updatedAt: now - 30 * DAY }), 'skip');
  // Trusted authors are never asked or closed; a stale label is removed.
  assert.equal(decide({ trust: 'team' }), 'skip');
  assert.equal(decide({ trust: 'vouched', labels: ['needs-rebase'] }), 'clear');
  // A maintainer can hold a PR open.
  assert.equal(decide({ labels: ['needs-rebase', 'keep-open'], updatedAt: now - 30 * DAY }), 'skip');
});

// A fake GitHub client that records writes, so the dry run can be checked.
function fakeGithub(pulls: { number: number; user: { login: string } }[]) {
  const writes: string[] = [];
  const write = (name: string) => async (args: { issue_number?: number; pull_number?: number }) => {
    writes.push(`${name} #${args.issue_number ?? args.pull_number}`);
    return { data: {} };
  };
  const github = {
    paginate: async () => pulls,
    rest: {
      pulls: { list: () => undefined, get: async ({ pull_number }: { pull_number: number }) => ({ data: { number: pull_number, state: 'open', labels: [] } }), update: write('close') },
      repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: 'read' } }) },
      issues: {
        createComment: write('comment'),
        addLabels: write('label'),
        getLabel: async () => ({ data: {} }),
        createLabel: write('create-label'),
      },
    },
  };
  return { github, writes };
}

test('enforceOpenLimit logs but writes nothing in a dry run, and closes when enforcing', async () => {
  const mine = [1, 2, 3, 4].map((number) => ({ number, user: { login: 'stranger' } }));
  const lists = { team: new Set(['alice']), vouch: { vouched: new Set<string>(), denounced: new Set<string>() } };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 4, user: { login: 'stranger' } } } };
  const logs: string[] = [];
  const core = { info: (line: string) => logs.push(line), warning: (line: string) => logs.push(line) };

  const dry = fakeGithub(mine);
  await rules.enforceOpenLimit({ github: dry.github, context, core, dryRun: true, lists });
  assert.deepEqual(dry.writes, []);
  assert.ok(logs.some((line) => line.startsWith('[dry run] would close #4')), logs.join('\n'));

  const real = fakeGithub(mine);
  await rules.enforceOpenLimit({ github: real.github, context, core, dryRun: false, lists });
  assert.deepEqual(real.writes, ['comment #4', 'close #4']);

  const team = fakeGithub(mine.map((pr) => ({ ...pr, user: { login: 'alice' } })));
  const teamContext = { ...context, payload: { pull_request: { number: 4, user: { login: 'alice' } } } };
  await rules.enforceOpenLimit({ github: team.github, context: teamContext, core, dryRun: false, lists });
  assert.deepEqual(team.writes, []);
});

test('sweep asks conflicting outsiders to rebase, and writes nothing in a dry run', async () => {
  const pulls = [
    { number: 7, user: { login: 'stranger' } },
    { number: 8, user: { login: 'alice' } },
  ];
  const lists = { team: new Set(['alice']), vouch: { vouched: new Set<string>(), denounced: new Set<string>() } };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: {} };
  const core = { info: () => undefined, warning: () => undefined };
  const detail = (number: number) => ({
    number, mergeable: false, labels: [], updated_at: new Date(now - DAY).toISOString(), base: { ref: 'dev' },
  });

  for (const dryRun of [true, false]) {
    const fake = fakeGithub(pulls);
    const rest = fake.github.rest as Record<string, any>;
    rest.pulls.get = async ({ pull_number }: { pull_number: number }) => ({ data: detail(pull_number) });
    await rules.sweep({ github: fake.github, context, core, dryRun, lists, now });
    assert.deepEqual(fake.writes, dryRun ? [] : ['label #7', 'comment #7']);
  }
});

test('a feature is a pull request whose title starts with feat', () => {
  for (const title of ['feat: add x', 'feat(ui): add x', 'feat!: drop y', 'FEAT: shout']) {
    assert.equal(rules.isFeatureTitle(title), true, title);
  }
  for (const title of ['fix: crash', 'docs: feature list', 'chore(feat): rename', 'feature: x', 'refactor: feat']) {
    assert.equal(rules.isFeatureTitle(title), false, title);
  }
});

test('feature pull requests are accepted only from the team', () => {
  assert.equal(rules.outsideFeature('unvouched', 'feat: x'), true);
  assert.equal(rules.outsideFeature('vouched', 'feat: x'), true);
  assert.equal(rules.outsideFeature('denounced', 'feat: x'), true);
  assert.equal(rules.outsideFeature('team', 'feat: x'), false);
  assert.equal(rules.outsideFeature('bot', 'feat: x'), false);
  assert.equal(rules.outsideFeature('unvouched', 'fix: x'), false);
});

test('labelVouch adds outside-feature to an outsider feature and only logs the close', async () => {
  const lists = { team: new Set(['alice']), vouch: { vouched: new Set<string>(), denounced: new Set<string>() } };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: {} };
  const logs: string[] = [];
  const core = { info: (line: string) => logs.push(line), warning: (line: string) => logs.push(line) };
  const run = async (login: string, title: string, current: string[] = []) => {
    const fake = fakeGithub([]);
    const issues = fake.github.rest.issues as Record<string, any>;
    issues.listLabelsOnIssue = async () => ({ data: current.map((name) => ({ name })) });
    issues.removeLabel = async ({ name }: { name: string }) => { fake.writes.push(`unlabel ${name}`); return { data: {} }; };
    issues.addLabels = async ({ labels }: { labels: string[] }) => { fake.writes.push(`label ${labels.join(',')}`); return { data: {} }; };
    await rules.labelVouch({ github: fake.github, context, core, lists, number: 5, login, title });
    return fake.writes;
  };

  assert.deepEqual(await run('stranger', 'feat: new page'), ['label vouch:unvouched', 'label outside-feature']);
  assert.ok(logs.some((line) => line.startsWith('[dry run] would close #5')), logs.join('\n'));
  assert.deepEqual(await run('stranger', 'fix: crash'), ['label vouch:unvouched']);
  // Retitled from feat to fix: the label comes off.
  assert.deepEqual(await run('stranger', 'fix: crash', ['vouch:unvouched', 'outside-feature']), ['unlabel outside-feature']);
  assert.deepEqual(await run('alice', 'feat: new page'), ['label vouch:trusted']);
});

test('enforceOpenLimit leaves a pull request labelled keep-open alone', async () => {
  const mine = [1, 2, 3, 4].map((number) => ({ number, user: { login: 'stranger' } }));
  const lists = { team: new Set(['alice']), vouch: { vouched: new Set<string>(), denounced: new Set<string>() } };
  const core = { info: () => undefined, warning: () => undefined };
  const context = (labels: string[]) => ({
    repo: { owner: 'o', repo: 'r' },
    payload: { pull_request: { number: 4, user: { login: 'stranger' }, labels: labels.map((name) => ({ name })) } },
  });

  const kept = fakeGithub(mine);
  await rules.enforceOpenLimit({ github: kept.github, context: context(['keep-open']), core, dryRun: false, lists });
  assert.deepEqual(kept.writes, []);

  const other = fakeGithub(mine);
  await rules.enforceOpenLimit({ github: other.github, context: context(['bug']), core, dryRun: false, lists });
  assert.deepEqual(other.writes, ['comment #4', 'close #4']);
});

test('enforceOpenLimit does nothing for a pull request that is already closed', async () => {
  const mine = [1, 2, 3].map((number) => ({ number, user: { login: 'stranger' } }));
  const lists = { team: new Set(['alice']), vouch: { vouched: new Set<string>(), denounced: new Set<string>() } };
  const core = { info: () => undefined, warning: () => undefined };
  const context = {
    repo: { owner: 'o', repo: 'r' },
    payload: { pull_request: { number: 4, state: 'closed', user: { login: 'stranger' }, labels: [] } },
  };
  const fake = fakeGithub(mine);
  await rules.enforceOpenLimit({ github: fake.github, context, core, dryRun: false, lists });
  assert.deepEqual(fake.writes, []);
});

 test('a queued limit job rechecks keep-open before closure', async () => {
 const mine = [1,2,3,4].map(number => ({number,user:{login:'stranger'}}));
 const fake = fakeGithub(mine);
 fake.github.rest.pulls.get = async ({pull_number}) => ({data:{number:pull_number,state:'open',labels:[{name:'keep-open'}]}} as any);
 const lists={team:new Set(['alice']),vouch:{vouched:new Set<string>(),denounced:new Set<string>()}};
 const context={repo:{owner:'o',repo:'r'},payload:{pull_request:{number:4,state:'open',user:{login:'stranger'},labels:[]}}};
 await rules.enforceOpenLimit({github:fake.github,context,core:{info:()=>{},warning:()=>{}},dryRun:false,lists});
 assert.deepEqual(fake.writes,[]);
 });

test('a notice remains truthful when keep-open arrives during posting', async()=>{
 const mine=[1,2,3,4].map(number=>({number,user:{login:'stranger'}}));const fake=fakeGithub(mine);let restored=false;let notice='';
 fake.github.rest.issues.createComment=async (args:any)=>{notice=args.body;restored=true;return {data:{}}};
 fake.github.rest.pulls.get=async ({pull_number})=>({data:{number:pull_number,state:'open',labels:restored?[{name:'keep-open'}]:[]}} as any);
 await rules.enforceOpenLimit({github:fake.github,context:{repo:{owner:'o',repo:'r'},payload:{pull_request:{number:4,user:{login:'stranger'}}}},core:{info:()=>{},warning:()=>{}},dryRun:false,lists:{team:new Set(['alice']),vouch:{vouched:new Set(),denounced:new Set()}}});
 assert.deepEqual(fake.writes,[]);assert.doesNotMatch(notice,/This one is closed/);assert.match(notice,/will close/);
});

test('a closure rechecks the author cap after another request closes',async()=>{
 const mine=[1,2,3,4].map(number=>({number,user:{login:'stranger'}}));const fake=fakeGithub(mine);let posted=false;
 fake.github.paginate=async()=>posted?mine.slice(1):mine;
 fake.github.rest.issues.createComment=async()=>{posted=true;return {data:{}}};
 await rules.enforceOpenLimit({github:fake.github,context:{repo:{owner:'o',repo:'r'},payload:{pull_request:{number:4,user:{login:'stranger'}}}},core:{info:()=>{},warning:()=>{}},dryRun:false,lists:{team:new Set(['alice']),vouch:{vouched:new Set(),denounced:new Set()}}});assert.deepEqual(fake.writes,[]);
});
