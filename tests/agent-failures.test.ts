import test from 'node:test';
import assert from 'node:assert/strict';
import type { RunEvent } from '../src/app/contracts.js';
import { explainFailure, turnProblem } from '../src/app/failures.js';
import { SIGN_IN_REFUSED } from '../src/providers/run.js';

const event = (seq: number, kind: RunEvent['kind'], text: string, status?: RunEvent['status']): RunEvent => ({ seq, turn: 1, kind, text, at: '2026-01-01T00:00:00.000Z', ...(status ? { status } : {}) });
const MODEL = '{"type":"error","status":400,"error":{"type":"invalid_request_error","code":"model_not_found","message":"The model \'gpt-x.1\' does not exist or you do not have access to it."}}';

test('errors are explained in plain words, with what to do', () => {
  const cases: Array<[string, RegExp, 'sign-in' | 'model' | null]> = [
    [MODEL, /can.t use gpt-x\.1/i, 'model'],
    ["The 'gpt-x.1' model is not supported when using Codex with a ChatGPT account.", /can.t use gpt-x\.1/i, 'model'],
    ['Failed to authenticate. API Error: 401 token has been revoked', /signed out/i, 'sign-in'],
    ['Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.', /signed out/i, 'sign-in'],
    ['You have hit your usage limit. Try again in 3 hours.', /limit/i, null],
    ['API Error: 529 overloaded_error', /busy/i, null],
    ['stream disconnected before completion: ECONNRESET', /reach/i, null],
  ];
  for (const [raw, title, action] of cases) {
    const found = explainFailure([raw], 'Codex');
    assert.match(found?.title ?? '', title, raw);
    assert.equal(found?.action, action, raw);
    assert.ok(found?.help);
    assert.doesNotMatch(`${found?.title}${found?.help}`, /[{}]|acp connect/, 'no raw text or command');
  }
  assert.equal(explainFailure(['something new'], 'Codex'), null);
});

test('a refresh token that was used already counts as a refused sign-in', () => {
  assert.match('Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.', SIGN_IN_REFUSED);
});

test('a failed turn is told once, with every raw line kept in the details', () => {
  const problem = turnProblem([
    event(1, 'request', 'hi'), event(2, 'error', `error: ${MODEL}`), event(3, 'error', `error: ${MODEL}`),
    event(4, 'status', 'needs you: Codex exited with code 1', 'needs-you'),
  ], 'Codex')!;
  assert.match(problem.title, /gpt-x\.1/);
  assert.deepEqual(problem.details, [MODEL, 'Codex exited with code 1']);
});

test('a message that only repeats the error is part of it, not something the agent said', () => {
  const problem = turnProblem([
    event(1, 'message', 'Looking.'), event(2, 'message', 'API Error: 401 revoked'), event(3, 'error', 'error: API Error: 401 revoked'),
    event(4, 'status', "needs you: Claude Code's sign-in was refused. Sign in again with: acp connect claude --again", 'needs-you'),
  ], 'Claude Code')!;
  assert.equal(problem.action, 'sign-in');
  assert.deepEqual(problem.repeated, [2]);
});

test('threads recorded before errors were kept apart from messages are explained too', () => {
  const problem = turnProblem([event(1, 'message', 'Failed to authenticate. API Error: 401'), event(2, 'status', 'needs you: sign-in was refused', 'needs-you')], 'Claude Code')!;
  assert.deepEqual([problem.action, problem.repeated], ['sign-in', [1]]);
});

test('an unknown error says so plainly and keeps the text', () => {
  const problem = turnProblem([event(1, 'error', 'error: odd thing'), event(2, 'status', 'needs you: Codex exited with code 3', 'needs-you')], 'Codex')!;
  assert.match(problem.title, /Codex stopped/);
  assert.deepEqual(problem.details, ['odd thing', 'Codex exited with code 3']);
});

test('a turn that did not fail has no problem, and acp\'s own reason stays as it is', () => {
  assert.equal(turnProblem([event(1, 'message', 'The API Error: page is fixed.'), event(2, 'status', 'done', 'done')], 'Codex'), null);
  assert.equal(turnProblem([event(1, 'status', 'needs you: Codex ran out of time after 15 minutes', 'needs-you')], 'Codex'), null);
});
