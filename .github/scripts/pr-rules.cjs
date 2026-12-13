// Pull request triage rules shared by pr-vouch.yml, pr-size.yml and pr-limits.yml.
// The rules are written down for people in CONTRIBUTING.md ("How pull requests are triaged").
//
// The workflows run on pull_request_target, which has a write token, so they load this file
// from the default branch and never check out or run code from a pull request.
// Tests: tests/pr-rules.test.ts (npm test).
'use strict';

const fs = require('node:fs');

const TEAM_PATH = '.github/TRIAGE_EXEMPTIONS.td';
const VOUCHED_PATH = '.github/VOUCHED.td';
const LOGIN = '([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})';
const TEAM_LINE = new RegExp(`^github:${LOGIN}$`);
const VOUCH_LINE = new RegExp(`^(-?)github:${LOGIN}(?:\\s+.*)?$`);
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_LIMIT = 3;
const CONFLICT_IDLE_MS = 7 * DAY_MS;
// A first sweep meets the whole backlog; this keeps one run from flooding people with notices.
const MAX_WRITES_PER_SWEEP = 50;

const REBASE_LABEL = 'needs-rebase';
const KEEP_OPEN_LABEL = 'keep-open';
const OUTSIDE_FEATURE_LABEL = 'outside-feature';
const FEATURE_LABEL = {
  name: OUTSIDE_FEATURE_LABEL,
  color: 'b60205',
  description: 'A feature from outside the team. Features are not accepted from outside; see CONTRIBUTING.md.',
};

const VOUCH_LABELS = [
  { name: 'vouch:trusted', color: '1f883d', description: 'Author is on the team, a bot, or on the vouch list.' },
  { name: 'vouch:unvouched', color: 'fbca04', description: 'Author is not on the team or the vouch list yet.' },
  { name: 'vouch:denounced', color: 'd1242f', description: 'Author is denounced in the vouch list.' },
];
const SIZE_LABELS = [
  { name: 'size:XS', color: '0e8a16', below: 10 },
  { name: 'size:S', color: '5ebd3e', below: 30 },
  { name: 'size:M', color: 'fbca04', below: 100 },
  { name: 'size:L', color: 'fe7d37', below: 500 },
  { name: 'size:XL', color: 'd93f0b', below: 1000 },
  { name: 'size:XXL', color: 'b60205', below: Infinity },
].map((label) => ({ ...label, description: 'Changed lines outside tests (tests count only when nothing else changed).' }));
const OTHER_LABELS = [
  { name: REBASE_LABEL, color: 'e4e669', description: 'Conflicts with its base branch. Closed after 7 quiet days.' },
  { name: KEEP_OPEN_LABEL, color: 'c5def5', description: 'A maintainer keeps this open; the PR limits skip it.' },
];

// ---- Lists ---------------------------------------------------------------------------------

function entries(text) {
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
}

// Fails closed: an empty or broken team list must never read as "nobody is on the team",
// which would put the open PR limit on the maintainers themselves.
function parseTeam(text) {
  const team = new Set();
  for (const line of entries(text)) {
    const match = TEAM_LINE.exec(line);
    if (!match) throw new Error(`${TEAM_PATH}: malformed entry "${line}"`);
    const login = match[1].toLowerCase();
    if (team.has(login)) throw new Error(`${TEAM_PATH}: duplicate entry "${line}"`);
    team.add(login);
  }
  if (team.size === 0) throw new Error(`${TEAM_PATH}: no entries`);
  return team;
}

// The vouch list starts empty, so empty is fine here. A broken line still fails the run,
// because skipping it could quietly drop a denouncement.
function parseVouched(text) {
  const vouched = new Set();
  const denounced = new Set();
  for (const line of entries(text)) {
    const match = VOUCH_LINE.exec(line);
    if (!match) throw new Error(`${VOUCHED_PATH}: malformed entry "${line}"`);
    const login = match[2].toLowerCase();
    const [listed, other] = match[1] ? [denounced, vouched] : [vouched, denounced];
    if (other.has(login)) throw new Error(`${VOUCHED_PATH}: ${login} is both vouched and denounced`);
    listed.add(login);
  }
  return { vouched, denounced };
}

function readLists(root = '.') {
  return {
    team: parseTeam(fs.readFileSync(`${root}/${TEAM_PATH}`, 'utf8')),
    vouch: parseVouched(fs.readFileSync(`${root}/${VOUCHED_PATH}`, 'utf8')),
  };
}

// ---- Decisions (pure, unit tested) ---------------------------------------------------------

// Write access counts even when the team list is out of date, so a new collaborator is never
// treated as an outsider. The team is checked before denouncements: removing someone's access
// is how a maintainer stops trusting them, not the vouch list.
function trustOf({ login, permission, team, vouch }) {
  const name = login.toLowerCase();
  if (WRITE_PERMISSIONS.has(permission) || team.has(name)) return 'team';
  if (name.endsWith('[bot]')) return 'bot';
  if (vouch.denounced.has(name)) return 'denounced';
  if (vouch.vouched.has(name)) return 'vouched';
  return 'unvouched';
}

function vouchLabel(trust) {
  if (trust === 'denounced') return 'vouch:denounced';
  if (trust === 'unvouched') return 'vouch:unvouched';
  return 'vouch:trusted';
}

function isTestFile(path) {
  return /(^|\/)tests?\//.test(path) || /(^|\/)__tests__\//.test(path) || /\.(test|spec)\.[^/]+$/.test(path);
}

function sizeLabel(lines) {
  return SIZE_LABELS.find((label) => lines < label.below).name;
}

// Tests are left out so a well-tested change is not labelled as a big one. A PR that only
// changes tests is sized by its tests.
function sizeOf(files) {
  let lines = 0;
  let testLines = 0;
  for (const file of files) {
    const changed = (file.additions ?? 0) + (file.deletions ?? 0);
    if (isTestFile(file.filename)) testLines += changed;
    else lines += changed;
  }
  const effective = lines === 0 ? testLines : lines;
  return { lines: effective, testLines, label: sizeLabel(effective) };
}

// CONTRIBUTING.md asks for a conventional title, so the title is the deterministic signal:
// "feat:", "feat(scope):" and "feat!:" are features. Anything else is not judged here.
function isFeatureTitle(title) {
  return /^feat(\([^)]*\))?!?:/i.test((title ?? '').trim());
}

// Only the team ships features. Vouched people are trusted for bug fixes, not features.
function outsideFeature(trust, title) {
  return trust !== 'team' && trust !== 'bot' && isFeatureTitle(title);
}

function isSubject(trust) {
  return trust === 'unvouched' || trust === 'denounced';
}

function overOpenLimit(trust, openCount) {
  return isSubject(trust) && openCount > OPEN_LIMIT;
}

// mergeable is true, false, or null while GitHub is still working it out; null decides nothing.
// Adding the label moves updatedAt, so the 7 days count from the notice or the last activity.
function decideConflict({ trust, labels, mergeable, updatedAt }, now) {
  const has = (name) => labels.includes(name);
  if (has(KEEP_OPEN_LABEL)) return 'skip';
  if (!isSubject(trust)) return has(REBASE_LABEL) ? 'clear' : 'skip';
  if (mergeable === null || mergeable === undefined) return 'skip';
  if (mergeable) return has(REBASE_LABEL) ? 'clear' : 'skip';
  if (!has(REBASE_LABEL)) return 'request-rebase';
  return now - updatedAt >= CONFLICT_IDLE_MS ? 'close' : 'skip';
}

// ---- GitHub I/O ----------------------------------------------------------------------------

async function ensureLabels(github, repo, labels) {
  for (const label of labels) {
    try {
      await github.rest.issues.getLabel({ ...repo, name: label.name });
    } catch (error) {
      if (error.status !== 404) throw error;
      try {
        await github.rest.issues.createLabel({ ...repo, name: label.name, color: label.color, description: label.description });
      } catch (createError) {
        // 422: another run created it first.
        if (createError.status !== 422) throw createError;
      }
    }
  }
}

// Puts exactly one label from `family` on the PR.
async function setOneLabel(github, repo, number, family, next) {
  const { data: current } = await github.rest.issues.listLabelsOnIssue({ ...repo, issue_number: number, per_page: 100 });
  const names = new Set(family.map((label) => label.name));
  for (const label of current) {
    if (!names.has(label.name) || label.name === next) continue;
    try {
      await github.rest.issues.removeLabel({ ...repo, issue_number: number, name: label.name });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  if (!current.some((label) => label.name === next)) {
    await github.rest.issues.addLabels({ ...repo, issue_number: number, labels: [next] });
  }
}

async function permissionOf(github, repo, login) {
  try {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({ ...repo, username: login });
    return data.permission;
  } catch (error) {
    // 404: not a collaborator (bots and outside accounts).
    if (error.status === 404) return 'none';
    throw error;
  }
}

async function trustFor(github, repo, login, lists) {
  return trustOf({ login, permission: await permissionOf(github, repo, login), ...lists });
}

async function labelVouch({ github, context, core, number, login, title, lists = readLists() }) {
  const repo = context.repo;
  const trust = await trustFor(github, repo, login, lists);
  const label = vouchLabel(trust);
  await ensureLabels(github, repo, [...VOUCH_LABELS, FEATURE_LABEL]);
  await setOneLabel(github, repo, number, VOUCH_LABELS, label);
  core.info(`PR #${number} by ${login}: ${trust} -> ${label}`);
  await labelOutsideFeature({ github, repo, core, number, trust, title });
}

// Labels only. Closing is not switched on yet, so it is always a dry run: the log says what
// would happen so the rule can be checked against real pull requests first.
async function labelOutsideFeature({ github, repo, core, number, trust, title }) {
  const { data: current } = await github.rest.issues.listLabelsOnIssue({ ...repo, issue_number: number, per_page: 100 });
  const has = current.some((label) => label.name === OUTSIDE_FEATURE_LABEL);
  if (outsideFeature(trust, title)) {
    if (!has) await github.rest.issues.addLabels({ ...repo, issue_number: number, labels: [OUTSIDE_FEATURE_LABEL] });
    await act(core, true, `close #${number}: a feature from outside the team ("${title}")`, async () => {});
  } else if (has) {
    try {
      await github.rest.issues.removeLabel({ ...repo, issue_number: number, name: OUTSIDE_FEATURE_LABEL });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
}

async function labelSize({ github, context, core }) {
  const repo = context.repo;
  const number = context.payload.pull_request.number;
  const files = await github.paginate(github.rest.pulls.listFiles, { ...repo, pull_number: number, per_page: 100 });
  const size = sizeOf(files);
  await ensureLabels(github, repo, SIZE_LABELS);
  await setOneLabel(github, repo, number, SIZE_LABELS, size.label);
  core.info(`PR #${number}: ${size.lines} lines counted (${size.testLines} in tests) -> ${size.label}`);
}

// Every write goes through here so a dry run can say what it would have done.
async function act(core, dryRun, what, write) {
  if (dryRun) {
    core.info(`[dry run] would ${what}`);
    return;
  }
  core.info(what);
  await write();
}

async function enforceOpenLimit({ github, context, core, dryRun, lists = readLists() }) {
  const repo = context.repo;
  const pr = context.payload.pull_request;
  const login = pr.user.login;
  // Removing keep-open from a closed pull request also fires this; a closed one is under no limit,
  // and counting it would send a false closure notice.
  if (pr.state === 'closed') {
    core.info(`PR #${pr.number}: closed, open limit skipped`);
    return;
  }
  // keep-open is how a maintainer reopens a pull request the limit closed; without this check
  // the reopened event would close it again.
  if ((pr.labels ?? []).some((label) => label.name === KEEP_OPEN_LABEL)) {
    core.info(`PR #${pr.number}: ${KEEP_OPEN_LABEL} label, open limit skipped`);
    return;
  }
  const trust = await trustFor(github, repo, login, lists);
  const open = await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', per_page: 100 });
  const mine = open.filter((item) => item.user.login.toLowerCase() === login.toLowerCase());
  // The pull request that triggered this run may not be listed yet.
  const count = mine.some((item) => item.number === pr.number) ? mine.length : mine.length + 1;
  if (!overOpenLimit(trust, count)) {
    core.info(`PR #${pr.number} by ${login} (${trust}): ${count} open, limit ${OPEN_LIMIT} does not apply or is not reached`);
    return;
  }
  await act(core, dryRun, `close #${pr.number}: ${login} has ${count} open pull requests`, async () => {
    // Events can wait in the queue while a maintainer restores the exemption.
    const eligible = async () => {
      const { data: current } = await github.rest.pulls.get({ ...repo, pull_number: pr.number });
      if (current.state !== 'open' || (current.labels ?? []).some(label => label.name === KEEP_OPEN_LABEL)) return false;
      const latest = await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', per_page: 100 });
      const currentCount = latest.filter(item => item.user.login.toLowerCase() === login.toLowerCase()).length;
      return overOpenLimit(trust, currentCount);
    };
    if (!await eligible()) return;
    await github.rest.issues.createComment({
      ...repo,
      issue_number: pr.number,
      body:
        `Thanks for the pull request. People outside the team can have ${OPEN_LIMIT} open pull requests at a time, ` +
        `and you have ${count}. The limit job will close this pull request if it is still open and not labelled keep-open; reopen it once one of the others is merged or closed. ` +
        'See CONTRIBUTING.md, "How pull requests are triaged".',
    });
    if (!await eligible()) return;
    await github.rest.pulls.update({ ...repo, pull_number: pr.number, state: 'closed' });
  });
}

async function sweep({ github, context, core, dryRun, lists = readLists(), now = Date.now() }) {
  const repo = context.repo;
  await ensureLabels(github, repo, OTHER_LABELS);
  const open = await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', per_page: 100 });
  const trustCache = new Map();
  let writes = 0;
  for (const listed of open) {
    if (writes >= MAX_WRITES_PER_SWEEP) {
      core.warning(`Stopped after ${MAX_WRITES_PER_SWEEP} changes; the next sweep continues.`);
      break;
    }
    const login = listed.user.login;
    if (!trustCache.has(login)) trustCache.set(login, await trustFor(github, repo, login, lists));
    // The list endpoint leaves out mergeable; only the single-PR read has it.
    const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: listed.number });
    const decision = decideConflict(
      {
        trust: trustCache.get(login),
        labels: pr.labels.map((label) => label.name),
        mergeable: pr.mergeable,
        updatedAt: Date.parse(pr.updated_at),
      },
      now,
    );
    const number = pr.number;
    if (decision === 'skip') continue;
    writes += 1;
    if (decision === 'clear') {
      await act(core, dryRun, `remove ${REBASE_LABEL} from #${number}`, () =>
        github.rest.issues.removeLabel({ ...repo, issue_number: number, name: REBASE_LABEL }),
      );
    } else if (decision === 'request-rebase') {
      await act(core, dryRun, `ask #${number} to rebase`, async () => {
        await github.rest.issues.addLabels({ ...repo, issue_number: number, labels: [REBASE_LABEL] });
        await github.rest.issues.createComment({
          ...repo,
          issue_number: number,
          body:
            `This pull request conflicts with \`${pr.base.ref}\`. Please rebase or merge \`${pr.base.ref}\` into it. ` +
            'If it still conflicts after 7 days with no activity, it is closed. ' +
            'See CONTRIBUTING.md, "How pull requests are triaged".',
        });
      });
    } else if (decision === 'close') {
      await act(core, dryRun, `close #${number}: conflicting and quiet for 7 days`, async () => {
        await github.rest.issues.createComment({
          ...repo,
          issue_number: number,
          body: 'Closed because it has conflicted with its base branch for 7 days with no activity. Rebase it and reopen it any time.',
        });
        await github.rest.pulls.update({ ...repo, pull_number: number, state: 'closed' });
      });
    }
  }
}

module.exports = {
  parseTeam,
  parseVouched,
  readLists,
  trustOf,
  vouchLabel,
  sizeOf,
  sizeLabel,
  isFeatureTitle,
  outsideFeature,
  overOpenLimit,
  decideConflict,
  labelVouch,
  labelSize,
  enforceOpenLimit,
  sweep,
};
