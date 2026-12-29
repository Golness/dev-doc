import { projectText } from './markdownText';
import type { Node } from '@milkdown/prose/model';

export interface EditorBookmark {
  selection?: { anchor: number; head: number };
  scroll?: number;
  prior?: string;
  latest?: string;
}

// Map text runs in document order. Markdown delimiters have no editable position in rich text.
export function selectionMap(doc: Node, source: string) {
  const runs: { rich: number; raw: number; size: number }[] = [];
  const projected = projectText(source);
  let cursor = 0;
  doc.descendants((node, rich) => {
    if (!node.isText || !node.text) return;
    const start = projected.text.indexOf(node.text, cursor);
    if (start < 0) return;
    for (let i = 0; i < node.text.length; ) {
      const raw = projected.offsets[start + i];
      let size = 1;
      while (i + size < node.text.length && projected.offsets[start + i + size] === raw + size)
        size++;
      runs.push({ rich: rich + i, raw, size });
      i += size;
    }
    cursor = start + node.text.length;
  });
  function map(value: number, from: 'rich' | 'raw', to: 'rich' | 'raw') {
    for (const run of runs) {
      if (value <= run[from] + run.size) return run[to] + Math.max(0, value - run[from]);
    }
    const last = runs.at(-1);
    return last ? last[to] + last.size : 0;
  }
  return {
    raw: (position: number) => map(position, 'rich', 'raw'),
    rich: (position: number) => map(position, 'raw', 'rich'),
  };
}
