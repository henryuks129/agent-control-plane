import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

// `npm test` runs from the repository root, and the compiled tests live in dist/tests,
// so the page is found from the working directory rather than from this file.
const siteDir = path.join(process.cwd(), 'site');
const read = (name: string): string => fs.readFileSync(path.join(siteDir, name), 'utf8');
const html = read('index.html');
const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
const REPO = 'https://github.com/henryuks129/agent-control-plane';
const LOCAL = 'http://127.0.0.1:4317';
const LATEST = `${REPO}/releases/latest/download/`;
const releaseFiles = createRequire(path.join(process.cwd(), 'package.json'))('./.github/scripts/release-files.cjs') as { FILES: Array<{ name: string }>; CHECKSUMS: string };

/** Every link with the classes of the elements around it, so a test knows when it shows. */
function linksInPlace(): Array<{ href: string; around: string[] }> {
  const links: Array<{ href: string; around: string[] }> = [];
  const open: Array<{ tag: string; classes: string[] }> = [];
  const body = html.slice(html.indexOf('<body>')).replace(/<!--[\s\S]*?-->/g, '');
  for (const [, close, tag, attributes] of body.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|[^">])*)>/g)) {
    if (close) { while (open.length && open.pop()!.tag !== tag); continue; }
    const classes = (/\sclass="([^"]*)"/.exec(attributes)?.[1] ?? '').split(' ');
    const href = /\shref="([^"]*)"/.exec(attributes)?.[1];
    if (tag === 'a' && href) links.push({ href, around: [...open.flatMap(item => item.classes), ...classes] });
    if (!['br', 'img', 'input', 'link', 'meta', 'hr'].includes(tag)) open.push({ tag, classes });
  }
  return links;
}

test('the page leads with the agreed headline and has one h1', () => {
  assert.equal((html.match(/<h1[\s>]/g) ?? []).length, 1);
  assert.match(html, /<html[^>]*\slang="en"/);
  assert.match(text, /All your coding agents\. One memory\./);
  assert.match(text, /Bring the agents you already pay for\./);
});

test('every link goes somewhere real', () => {
  const hrefs = [...html.matchAll(/<a\b[^>]*?\shref="([^"]*)"/g)].map(match => match[1]);
  assert.ok(hrefs.length > 8);
  assert.equal((html.match(/<a\b/g) ?? []).length, hrefs.length, 'every <a> has an href');
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
  for (const href of hrefs) {
    assert.notEqual(href.trim(), '', 'empty href');
    assert.notEqual(href, '#', 'placeholder href');
    if (href === 'demo/index.html') continue;
    if (href.startsWith('#')) assert.ok(ids.has(href.slice(1)), `${href} resolves`);
    // acp on the visitor's own computer; the page says what to do when nothing answers.
    else if (href === LOCAL) continue;
    else assert.match(href, /^https:\/\//, `${href} is an https link`);
  }
});

// The design's install names (a brew cask, a winget id) are not registered yet.
// Showing them would send visitors to commands that fail.
test('only install steps that work today are shown, and no design placeholders remain', () => {
  assert.doesNotMatch(html, /brew install --cask acp|winget install ACP|\[domain\]|\[version\]|\[os\]/);
  assert.ok(text.includes(`git clone ${REPO}.git`), 'the quick start clones the real repository');
  assert.ok(text.includes('docker compose up -d'));
});

test('the page loads only its own scripts and Google Fonts', () => {
  const scripts = [...html.matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(scripts, ['download.js']);
  for (const [, href] of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)) {
    assert.match(href, /^https:\/\/fonts\.googleapis\.com\//);
  }
});

test('the landing page embeds the current app preview without enabling server access', () => {
  const frame = html.match(/<iframe[\s\S]*?<\/iframe>/)?.[0] ?? '';
  assert.match(frame, /sandbox="allow-scripts"/);
  assert.match(frame, /title="ACP sample workspace"/);
  assert.match(frame, /srcdoc=/);
  assert.match(frame, /default-src 'none'/);
  assert.match(frame, /form-action 'none'/);
  assert.match(frame, /preview[.]js/);
  assert.doesNotMatch(html, /app-demo\.js/);
  assert.match(text, /Sample data only/);
  const preview = fs.readFileSync(path.join(process.cwd(), 'web/demo/index.html'), 'utf8');
  assert.match(preview, /connect-src 'none'/);
  assert.match(preview, /form-action 'none'/);
});

test('every build is offered under the name the release gives it, with its checksums', () => {
  const offered = new Set(linksInPlace().map(link => link.href).filter(href => href.startsWith(LATEST)).map(href => href.slice(LATEST.length)));
  assert.deepEqual([...offered].sort(), [...releaseFiles.FILES.map(file => file.name), releaseFiles.CHECKSUMS].sort());
});

test('until a release is published, no visible link needs one and the page says what works today', () => {
  assert.match(html, /<html[^>]*\sdata-release="(?:none|published)"/);
  assert.match(html, /\[data-release="none"\] \.released,\s*\[data-release="published"\] \.unreleased\s*\{\s*display:\s*none\s*!important/);
  for (const { href, around } of linksInPlace()) {
    if (/\/releases|guides\/desktop\.md/.test(href)) assert.ok(around.includes('released'), `${href} shows only once a release exists`);
  }
  assert.match(text, /first release is not out yet/);
  assert.ok(linksInPlace().some(link => link.href === '#start' && link.around.includes('unreleased')), 'it points to what works today');
});

test('both Mac builds are labelled, with how to tell which one is right', () => {
  assert.match(text, /Apple silicon/);
  assert.match(text, /Intel/);
  assert.match(text, /About This Mac/);
  assert.match(text, /System type/);
  assert.match(text, /uname -m/);
});

test('the first-open steps are honest and never switch off protection for the whole computer', () => {
  const guide = fs.readFileSync(path.join(process.cwd(), 'docs/guides/desktop.md'), 'utf8');
  for (const [name, words] of [['page', text], ['guide', guide.replace(/\s+/g, ' ')]] as const) {
    assert.match(words, /not signed/, name);
    assert.match(words, /Open Anyway/, name);
    assert.match(words, /Privacy & Security|Privacy &amp; Security/, name);
    assert.match(words, /Run anyway/, name);
    assert.match(words, /Smart App Control/, name);
    assert.doesNotMatch(words, /spctl|master-disable|--no-sandbox|apparmor_restrict|xattr|right-click|Control-click and/i, name);
  }
  assert.match(guide, /US\$99 a year/);
});

test('people who already run acp can open it from the page, and learn what to do when nothing is there', () => {
  assert.ok(linksInPlace().some(link => link.href === LOCAL && !link.around.includes('released') && !link.around.includes('unreleased')));
  assert.match(text, /Open acp on this computer/);
  assert.match(text, /acp start/);
  // Where acp cannot tell whose browser it is, `acp open` starts one with a single-use code.
  assert.match(text, /acp open/);
  assert.match(text, /docker compose exec acp acp open/);
  // A browser never needs the API's token, so the page must not send people to look for it.
  assert.doesNotMatch(text, /api-token|access token/i);
});

/** What download.js works out for a browser, without a page. */
function detect(navigator: Record<string, unknown>): string | null {
  const sandbox = { navigator, document: { querySelector: () => null }, window: {} as Record<string, unknown> };
  vm.runInNewContext(read('download.js'), sandbox);
  return (sandbox.window.acpDownload as { system(): string | null }).system();
}

test('the page suggests the visitor\'s system, and nothing on phones and tablets', () => {
  assert.equal(detect({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }), 'mac');
  assert.equal(detect({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', maxTouchPoints: 10 }), 'windows');
  assert.equal(detect({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', maxTouchPoints: 0 }), 'linux');
  // An iPad says it is a Mac; only its touch screen gives it away.
  assert.equal(detect({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }), null);
  assert.equal(detect({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 }), null);
  assert.equal(detect({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', maxTouchPoints: 5 }), null);
  assert.equal(detect({ userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)', maxTouchPoints: 0 }), null);
});
