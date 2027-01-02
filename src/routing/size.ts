// How big a request is, guessed from what is already known about it.
//
// This runs before every routed request, so it must not call a model
// (ADR-0007 forces: no extra model call on the hot path). It only reads the
// request, the mode and the files, and the same input always gives the same
// answer, so a decision can be explained and tested.

import type { RunMode } from '../providers/registry.js';

export type SizeClass = 'S' | 'M' | 'L';

export interface SizeInput {
  request: string;
  mode: RunMode;
  files: string[];
  /** A size a planner already decided. It wins over the signals below. */
  planned?: SizeClass;
}

export interface SizeEstimate {
  size: SizeClass;
  /** The sum of the signals. 0 or less is S, 1 to 2 is M, 3 or more is L. */
  score: number;
  /** Each signal that counted, in words the user can check. */
  reasons: string[];
}

// Words that mark a change as small whatever else the request says.
const SMALL_WORDS = ['rename', 'typo', 'typos', 'spelling', 'wording', 'reword', 'comment', 'docstring', 'bump', 'reformat', 'lint'];

// Words that mark serious work: many files, design choices or hard debugging.
const LARGE_WORDS = [
  'architecture', 'architectural', 'redesign', 'refactor', 'rewrite', 'overhaul', 'migrate', 'migration',
  'implement', 'feature', 'across', 'end-to-end', 'from scratch', 'multi-file',
  'debug', 'race condition', 'deadlock', 'memory leak', 'concurrency', 'flaky', 'performance', 'security',
];

const QUESTION_START = /^(what|where|why|how|which|who|when|does|do|is|are|can|should|explain)\b/i;

// Whole words only: "prefix" is not "fix" and "testimony" is not "test".
const has = (text: string, phrase: string) => new RegExp(`(^|[^a-z0-9-])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9-])`, 'i').test(text);

export function estimateSize(input: SizeInput): SizeEstimate {
  if (input.planned) return { size: input.planned, score: 0, reasons: [`the planner estimated ${input.planned}`] };

  const request = input.request.trim();
  const reasons: string[] = [];
  let score = 0;
  const add = (points: number, reason: string) => { score += points; reasons.push(reason); };

  if (input.mode === 'edit') add(1, 'it may change files');
  else add(-1, 'it only reads and answers');

  const files = input.files.length;
  if (files === 1) add(-1, 'one file');
  else if (files >= 5) add(2, `${files} files`);
  else if (files >= 2) add(1, `${files} files`);

  const small = SMALL_WORDS.filter(word => has(request, word));
  if (small.length) add(-2, `small-change word "${small[0]}"`);
  else if (input.mode === 'ask' && (request.endsWith('?') || QUESTION_START.test(request))) add(-2, 'a question about the code');

  // The first word of serious work counts 2 and each further one 1, up to 3,
  // so a long list of buzzwords cannot outweigh everything else.
  const large = LARGE_WORDS.filter(word => has(request, word));
  if (large.length) add(Math.min(3, large.length + 1), `serious-work word${large.length > 1 ? 's' : ''} ${large.map(word => `"${word}"`).join(', ')}`);

  if (input.mode === 'edit' && (has(request, 'test') || has(request, 'tests'))) add(1, 'tests are asked for');

  const words = request.split(/\s+/).filter(Boolean).length;
  if (words > 200) add(2, `a long request (${words} words)`);
  else if (words > 80) add(1, `a long request (${words} words)`);

  const size: SizeClass = score <= 0 ? 'S' : score <= 2 ? 'M' : 'L';
  return { size, score, reasons };
}
