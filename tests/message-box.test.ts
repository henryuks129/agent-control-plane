// The message box's own rules: what it says, and what closes its menus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepsMenuOpen, messagePlaceholder } from '../web/src/message-box.js';

test('the message box never reads as a login code field', () => {
  // Password extensions take a field that mentions a "code" for a one-time
  // code and cover it with their own pop-up. "Claude Code" was enough.
  for (const waits of [true, false]) assert.doesNotMatch(messagePlaceholder(waits), /code|password|user ?name|e-?mail/i);
  assert.notEqual(messagePlaceholder(true), messagePlaceholder(false));
});

test('a press anywhere but the open menu or its button closes it', () => {
  const inside = (...matches: string[]) => ({ closest: (selector: string) => (matches.some(match => selector.includes(match)) ? {} : null) }) as unknown as Element;
  assert.equal(keepsMenuOpen(inside('.popover')), true);
  assert.equal(keepsMenuOpen(inside('[data-menu-button]')), true);
  assert.equal(keepsMenuOpen(inside('.composer')), false, 'the rest of the message box');
  assert.equal(keepsMenuOpen(inside()), false);
  assert.equal(keepsMenuOpen(null), false);
});
