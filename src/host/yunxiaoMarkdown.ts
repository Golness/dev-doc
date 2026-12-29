import { yxErrors } from '../shared/errors/yx';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import { marked } from 'marked';
import { AppError } from '../shared/errors';
import { record } from '../shared/workspace';

// Bound table expansion before serializing the final UTF-8 document.
const MAX_COLUMNS = 256;
const MAX_CELLS = 80_000;
const MAX_TABLE_CODE_UNITS = 256 * 1024;

type Node = DefaultTreeAdapterMap['childNode'];
type Element = DefaultTreeAdapterMap['element'];
type Image = (url: string) => Promise<string>;
const attr = (el: Element, name: string) => el.attrs.find((a) => a.name === name)?.value ?? '';
export const literal = (value: string) =>
  value.replace(/([\\[\]*_`<>])/g, '\\$1').replace(/[\r\n]+/g, ' ');
function elements(node: Element): Element[] {
  return node.childNodes.filter((child): child is Element => 'tagName' in child);
}

/** Expand merged cells before emitting GFM so later columns retain their positions. */
async function table(node: Element, render: (nodes: Node[]) => Promise<string>) {
  const rows = elements(node).flatMap((e) =>
    e.tagName === 'tr' ? [e] : elements(e).filter((r) => r.tagName === 'tr'),
  );
  const grid: string[][] = rows.map(() => []);
  let width = 0,
    budget = 0;
  for (const [y, row] of rows.entries()) {
    let x = 0;
    for (const cell of elements(row)) {
      while (grid[y][x] !== undefined) x++;
      const w = Number(attr(cell, 'colspan') || 1),
        h = Number(attr(cell, 'rowspan') || 1);
      if (
        !Number.isInteger(w) ||
        !Number.isInteger(h) ||
        w < 1 ||
        h < 1 ||
        x + w > MAX_COLUMNS ||
        y + h > rows.length
      )
        throw new AppError(yxErrors.format);
      const value = (await render(cell.childNodes))
        .trim()
        .replace(/\n+/g, '<br>')
        .replace(/\|/g, '\\|');
      budget += (value.length + 3) * w * h;
      if (budget > MAX_TABLE_CODE_UNITS) throw new AppError(yxErrors.format);
      for (let i = y; i < y + h; i++) for (let j = x; j < x + w; j++) grid[i][j] = value;
      x += w;
      width = Math.max(width, x);
    }
  }
  if (!width) return '';
  if (grid.length * width > MAX_CELLS) throw new AppError(yxErrors.format);
  grid.splice(1, 0, Array<string>(width).fill('---'));
  return (
    '\n\n' +
    grid
      .map((row) => '| ' + Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ') + ' |')
      .join('\n') +
    '\n\n'
  );
}
async function rich(html: string, image: Image) {
  const fragment = parseFragment(html);
  async function render(nodes: Node[], depth = 0): Promise<string> {
    if (depth > 80) throw new AppError(yxErrors.format);
    let result = '';
    for (const node of nodes) {
      if ('value' in node) {
        result += literal(node.value.replace(/\s+/g, ' '));
        continue;
      }
      if (!('tagName' in node)) continue;
      const tag = node.tagName;
      if (['script', 'style', 'noscript'].includes(tag)) continue;
      if (tag === 'img') {
        result += '![' + literal(attr(node, 'alt')) + '](' + (await image(attr(node, 'src'))) + ')';
        continue;
      }
      if (tag === 'table') {
        result += await table(node, (n) => render(n, depth + 1));
        continue;
      }
      if (tag === 'ul' || tag === 'ol') {
        let i = Number(attr(node, 'start') || 1);
        result += '\n';
        for (const li of elements(node)) {
          const prefix = tag === 'ol' ? i++ + '. ' : '- ';
          result +=
            prefix +
            (await render(li.childNodes, depth + 1))
              .trim()
              .replace(/\n/g, '\n' + ' '.repeat(prefix.length)) +
            '\n';
        }
        result += '\n';
        continue;
      }
      const inner = await render(node.childNodes, depth + 1);
      if (/^h[1-6]$/.test(tag))
        result += '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + inner.trim() + '\n\n';
      else if (tag === 'br') result += '  \n';
      else if (tag === 'hr') result += '\n\n---\n\n';
      else if (['p', 'div', 'section', 'article'].includes(tag)) result += '\n\n' + inner + '\n\n';
      else if (tag === 'a' && attr(node, 'href'))
        result += '[' + inner + '](<' + attr(node, 'href').replace(/>/g, '%3E') + '>)';
      else if (tag === 'strong' || tag === 'b') result += '**' + inner + '**';
      else if (tag === 'em' || tag === 'i') result += '*' + inner + '*';
      else if (tag === 'blockquote')
        result += '\n> ' + inner.trim().replace(/\n/g, '\n> ') + '\n\n';
      else result += inner;
    }
    return result;
  }
  return (await render(fragment.childNodes)).replace(/\n(?:[ \t]*\n)+/g, '\n\n').trim();
}

/** Parse Markdown images without interpreting code samples as network requests. */
export async function markdown(content: unknown, format: unknown, image: Image) {
  if (content === null || content === '') return '';
  if (typeof content !== 'string') throw new AppError(yxErrors.format);
  if (format === 'RICHTEXT') {
    let html: unknown = content;
    if (content.trimStart().startsWith('{')) {
      try {
        html = record(JSON.parse(content)).htmlValue;
      } catch {
        throw new AppError(yxErrors.format);
      }
    }
    if (typeof html !== 'string' || !html.trimStart().startsWith('<'))
      throw new AppError(yxErrors.format);
    return rich(html, image);
  }
  if (format !== 'MARKDOWN') throw new AppError(yxErrors.format);
  const source = content.replace(/\r\n?/g, '\n');
  const tasks: Array<{ start: number; end: number; url: string; alt: string }> = [];
  let offset = 0;
  marked.walkTokens(marked.lexer(source), (token) => {
    if (token.type === 'code' || token.type === 'codespan') {
      const index = source.indexOf(token.raw, offset);
      if (index >= 0) offset = index + token.raw.length;
    }
    if (token.type !== 'image' && token.type !== 'html') return;
    const index = source.indexOf(token.raw, offset);
    if (index < 0) throw new AppError(yxErrors.format);
    offset = index + token.raw.length;
    if (token.type === 'image') {
      tasks.push({ start: index, end: offset, url: token.href, alt: token.text });
      return;
    }
    const html = parseFragment(token.raw, { sourceCodeLocationInfo: true });
    const queue = [...html.childNodes];
    for (const el of queue) {
      if (!('tagName' in el)) continue;
      queue.push(...el.childNodes);
      const loc = el.sourceCodeLocation;
      if (el.tagName === 'img' && loc)
        tasks.push({
          start: index + loc.startOffset,
          end: index + loc.endOffset,
          url: attr(el, 'src'),
          alt: attr(el, 'alt'),
        });
    }
  });
  let output = '',
    last = 0;
  for (const item of tasks.sort((a, b) => a.start - b.start)) {
    output +=
      source.slice(last, item.start) +
      '![' +
      literal(item.alt) +
      '](' +
      (await image(item.url)) +
      ')';
    last = item.end;
  }
  return output + source.slice(last);
}
