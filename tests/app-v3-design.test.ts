import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// The combined app design is plain files with no build step, so these checks
// read them as text. `npm test` runs from the repository root.
const dir = path.join(process.cwd(), 'design-library', 'candidates', 'app-v3');
const read = (name: string): string => {
  const file = path.join(dir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};

test('the app v3 design has its pages, scripts, tokens and a README', () => {
  for (const name of ['index.html', 'logos.html', 'app.css', 'app.js', 'logos.js', 'tokens.css', 'README.md']) {
    assert.ok(read(name).length > 0, `${name} is missing or empty`);
  }
});

test('every local file the pages and scripts load exists', () => {
  for (const name of ['index.html', 'logos.html', 'app.js']) {
    const text = read(name);
    const targets = [...text.matchAll(/(?:href|src)="([^"#?$]+)"/g), ...text.matchAll(/'(assets\/[^']+)'/g)].map(m => m[1]);
    for (const target of targets) {
      if (/^(https?:|mailto:|data:)/.test(target)) continue;
      assert.ok(fs.existsSync(path.join(dir, target)), `${name}: "${target}" points at a missing file`);
    }
  }
});

test('the design loads nothing from the network', () => {
  for (const name of ['index.html', 'logos.html', 'app.js', 'logos.js', 'app.css']) {
    assert.doesNotMatch(read(name), /(src|href)="https?:|url\(https?:|fetch\(/, `${name} reaches the network`);
  }
});

test('the preview controls stay hidden unless asked for', () => {
  assert.match(read('app.js'), /P\.get\('controls'\) === '1'/);
  assert.match(read('app.js'), /if \(!CONTROLS\) return '';/);
});

test('a message draft lives in app state, so it survives pages and samples without the composer', () => {
  const js = read('app.js');
  // Typing updates the state; every new message box is filled from it.
  assert.match(js, /let draft = '';/);
  assert.match(js, /e\.target\.id === 'ask'\) draft = e\.target\.value/);
  assert.match(js, /if \(\$\('#ask'\)\) \$\('#ask'\)\.value = draft;/);
  // The old approach read the draft back from the page, which loses it once the box is gone.
  assert.doesNotMatch(js, /const draft = \$\('#ask'\)/);
});

test('labels hidden on narrow screens keep their accessible names', () => {
  assert.doesNotMatch(read('app.css'), /\.lbl\{display:none\}/);
  assert.match(read('app.css'), /\.top \.actions \.lbl,\.composer \.lbl\{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset\(50%\);white-space:nowrap\}/);
});

test('the closed phone sidebar is out of the tab order and the accessibility tree', () => {
  const css = read('app.css');
  assert.match(css, /\.sidebar\{[^}]*visibility:hidden/);
  assert.match(css, /\.sidebar\.open\{[^}]*visibility:visible/);
});

test('logo icon samples wrap instead of being clipped', () => {
  assert.match(read('logos.html'), /\.sizes\{[^}]*flex-wrap:wrap/);
});
