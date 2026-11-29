import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// `npm test` runs from the repository root, and the compiled tests live in dist/tests,
// so the page is found from the working directory rather than from this file.
const siteDir = path.join(process.cwd(), 'site');
const read = (name: string): string => fs.readFileSync(path.join(siteDir, name), 'utf8');
const html = read('index.html');
const demo = read('app-demo.js');
const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
const REPO = 'https://github.com/henryuks129/agent-control-plane';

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
    if (href.startsWith('#')) assert.ok(ids.has(href.slice(1)), `${href} resolves`);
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
  assert.deepEqual(scripts, ['app-demo.js']);
  for (const [, href] of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)) {
    assert.match(href, /^https:\/\/fonts\.googleapis\.com\//);
  }
});

test('the clickable app demo renders every view without a browser', () => {
  assert.match(html, /<div[^>]*\sid="app-demo"/);
  const root = { innerHTML: '', addEventListener() {} };
  const sandbox = { document: { getElementById: (id: string) => (id === 'app-demo' ? root : null) }, setTimeout: () => 0, window: {} as Record<string, unknown> };
  vm.runInNewContext(demo, sandbox);
  const api = sandbox.window.acpDemo as { show(view: string): void };
  for (const view of ['thread', 'review', 'agents', 'project', 'design', 'memory', 'report']) {
    api.show(view);
    assert.ok(root.innerHTML.length > 200, `${view} renders`);
    assert.doesNotMatch(root.innerHTML, /undefined|NaN|\{\{/, `${view} has no template leftovers`);
  }
});
