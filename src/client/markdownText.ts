import { literalMatches } from './literalSearch';
import { Lexer, type Token } from 'marked';

export type Projection = { text: string; offsets: number[] };
// Project visible text to source offsets. Link destinations and formatting markers have no caret.
export function projectText(source: string, trackOffsets = true): Projection {
  let text = '';
  const offsets: number[] = [];
  function append(value: string, start: number) {
    text += value;
    if (trackOffsets) for (let i = 0; i < value.length; i++) offsets.push(start + i);
  }
  function walk(tokens: Token[], start: number) {
    for (const token of tokens) {
      const raw = token.raw;
      if (token.type === 'html' || token.type === 'image') {
        start += raw.length;
        continue;
      }
      if ('tokens' in token && token.tokens?.length) {
        const prefix =
          token.type === 'link'
            ? 1
            : token.type === 'strong' || token.type === 'del'
              ? 2
              : token.type === 'em'
                ? 1
                : 0;
        walk(token.tokens, start + prefix);
      } else if (token.type === 'escape') {
        append(raw.slice(1), start + 1);
      } else if (token.type === 'codespan') {
        const fence = raw.match(/^`+/)?.[0].length ?? 1;
        const body = raw.slice(fence, -fence);
        if (body.startsWith(' ') && body.endsWith(' ') && body.trim())
          append(body.slice(1, -1), start + fence + 1);
        else append(body, start + fence);
      } else append(raw, start);
      start += raw.length;
    }
  }
  let start = 0,
    fence = '';
  for (const line of source.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
      else append(line, start);
    } else if (marker) fence = marker;
    else {
      const prefix = /^ {0,3}(?:#{1,6}\s+|>\s?|(?:[-+*]|\d+[.)])\s+)/.exec(line)?.[0].length ?? 0;
      const body = line.slice(prefix);
      if (/[\\\[*_`~<]/.test(body)) {
        try {
          walk(Lexer.lexInline(body), start + prefix);
        } catch {
          append(body, start + prefix);
        }
      } else append(body, start + prefix);
    }
    start += line.length;
    if (start < source.length) append('\n', start++);
  }
  return { text, offsets };
}
export function matchOffsets(source: string, term: string) {
  const { text, offsets } = projectText(source);
  return Array.from(literalMatches(text, term), ([start, end]): [number, number] => [
    offsets[start],
    offsets[end - 1] + 1,
  ]);
}
