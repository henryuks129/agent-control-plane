import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// `npm test` runs from the repository root, and the compiled tests live in dist/tests,
// so the page is found from the working directory rather than from this file.
const siteDir = path.join(process.cwd(), 'site');
const read = (name: string): string => fs.readFileSync(path.join(siteDir, name), 'utf8');
const html = read('index.html');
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
    if (href === 'demo/index.html') continue;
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
  assert.deepEqual(scripts, []);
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
