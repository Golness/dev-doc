import { diffLines } from 'diff';

export type Decision = 'accept' | 'reject';
interface Change {
  index: number;
  before: string;
  after: string;
  decision?: Decision;
}
type Part = { text: string } | Change;
export interface Comparison {
  readonly parts: readonly Part[];
  readonly count: number;
  readonly whole: boolean;
}

/** Keep the exact split with its decisions, including when the time budget forces a replacement. */
export function compareText(before: string, after: string): Comparison {
  if (before === after) return { parts: [{ text: before }], count: 0, whole: false };
  const chunks = diffLines(before, after, { timeout: 100, maxEditLength: 20000 });
  if (!chunks) return { parts: [{ index: 1, before, after }], count: 1, whole: true };
  const parts: Part[] = [];
  let count = 0;
  for (const chunk of chunks) {
    if (!chunk.added && !chunk.removed) {
      parts.push({ text: chunk.value });
      continue;
    }
    let part = parts.at(-1);
    if (!part || 'text' in part) {
      part = { index: ++count, before: '', after: '' };
      parts.push(part);
    }
    part[chunk.added ? 'after' : 'before'] += chunk.value;
  }
  return { parts, count, whole: false };
}

export function decide(review: Comparison, index: number | 'all', decision: Decision): Comparison {
  return {
    ...review,
    parts: review.parts.map((part) =>
      'text' in part || (index !== 'all' && part.index !== index) ? part : { ...part, decision },
    ),
  };
}

export function pending(review: Comparison) {
  return review.parts.reduce((n, part) => n + Number(!('text' in part) && !part.decision), 0);
}

/** Unresolved changes always retain the original text. */
export function mergeText(review: Comparison) {
  return review.parts
    .map((part) =>
      'text' in part ? part.text : part.decision === 'accept' ? part.after : part.before,
    )
    .join('');
}
