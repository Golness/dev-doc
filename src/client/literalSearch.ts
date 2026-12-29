// Match the original string so case folding never shifts a DOM or Markdown offset.
export function* literalMatches(text: string, term: string): Generator<[number, number]> {
  if (!term) return;
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  for (const hit of text.matchAll(pattern)) yield [hit.index, hit.index + hit[0].length];
}
export function countMatches(text: string, term: string) {
  let count = 0;
  for (const _match of literalMatches(text, term)) count++;
  return count;
}
