// The chosen identity: "Message" (the letter a as a chat bubble) is the
// icon, and "Linked name" is the full name. Pages draw MARK in a 24-unit
// box and WORD in a box `WORD.w` wide, so those shapes stay as they are.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MARK, WORD } from '../web/src/brand.js';

const MESSAGE = 'M23 5a19 19 0 1 0 0 38h16a3 3 0 0 0 3-3V24A19 19 0 0 0 23 5Zm0 11.5a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15Z';

test('the icon is the Message mark, drawn to fit the 24-unit box', () => {
  assert.ok(MARK.includes(MESSAGE), 'the chosen drawing');
  assert.match(MARK, /fill-rule="evenodd"/, 'the bowl of the a is a hole');
  assert.match(MARK, /scale\(0\.5\)/, 'from its 48-unit grid to the 24-unit box');
});

test('the full name is the linked name, about as wide and tall as before', () => {
  assert.match(WORD.body, /M25\.5 6v23\.5/, 'the chosen drawing');
  assert.ok(WORD.w > 45 && WORD.w < 60, String(WORD.w));
});

test('the favicon shows the same mark', () => {
  const favicon = fs.readFileSync(path.join(process.cwd(), 'web', 'public', 'favicon.svg'), 'utf8');
  assert.ok(favicon.includes(MESSAGE));
});
