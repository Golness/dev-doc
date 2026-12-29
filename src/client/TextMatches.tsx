import { literalMatches } from './literalSearch';
import { matchOffsets } from './markdownText';
import * as React from 'react';
import type { Translate } from './locale';
import { Button } from './Controls';
import css from './files.module.css';

// CSS highlights keep search decorations out of the ProseMirror document.
export function ranges(root: HTMLElement, term: string) {
  const found: Range[] = [];
  if (!term) return found;
  const nodes = root.ownerDocument.createTreeWalker(root, window.NodeFilter.SHOW_TEXT);
  let group: Element | null = null;
  let parts: { node: Node; start: number; end: number }[] = [];
  let text = '';
  function flush() {
    let i = 0;
    for (const [start, end] of literalMatches(text, term)) {
      while (i < parts.length && parts[i].end <= start) i++;
      let j = i;
      while (j < parts.length && parts[j].end < end) j++;
      if (j === parts.length) break;
      const hit = root.ownerDocument.createRange();
      hit.setStart(parts[i].node, start - parts[i].start);
      hit.setEnd(parts[j].node, end - parts[j].start);
      found.push(hit);
    }
    parts = [];
    text = '';
  }
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const parent = node.parentElement;
    if (
      !parent ||
      parent.closest(
        'button,[hidden],[aria-hidden="true"],[contenteditable="false"]:not(.ProseMirror)',
      )
    )
      continue;
    const block = parent.closest('p,h1,h2,h3,h4,h5,h6,td,th,li,pre');
    if (block !== group) {
      flush();
      group = block;
    }
    const start = text.length;
    text += node.textContent ?? '';
    parts.push({ node, start, end: text.length });
  }
  flush();
  return found;
}

export function TextMatches({
  source,
  matches,
  root,
  term,
  t,
  index,
  select,
}: {
  source?: string;
  matches?: Range[];
  root: HTMLElement | null;
  term: string;
  t: Translate;
  index: number;
  select: (n: number) => void;
}) {
  const id = 'devdoc' + React.useId().replace(/[^a-z0-9]/gi, '');
  const hits = React.useMemo(() => {
    if (matches) return matches;
    if (!root) return [];
    const node = root.querySelector('code')?.firstChild;
    if (source === undefined || !node || node.textContent !== source) return ranges(root, term);
    return matchOffsets(source, term).map(([start, end]) => {
      const range = root.ownerDocument.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      return range;
    });
  }, [source, root, term, matches]);
  const current = Math.min(index, hits.length - 1);
  React.useLayoutEffect(() => {
    if (current < 0 || !root?.isConnected) return;
    const hit = hits[current];
    const pane = root.closest<HTMLElement>('[data-document-scroll],pre') ?? root.parentElement;
    if (pane) {
      const box = hit.getBoundingClientRect(),
        view = pane.getBoundingClientRect();
      if (box.top < view.top || box.bottom > view.bottom)
        pane.scrollTop += box.top - view.top - pane.clientHeight / 3;
      if (box.left < view.left || box.right > view.right)
        pane.scrollLeft += box.left - view.left - 16;
    }
    if (typeof Highlight === 'undefined' || !CSS.highlights) return;
    const group = new Highlight();
    for (const match of hits) group.add(match);
    CSS.highlights.set(id, group);
    CSS.highlights.set(id + 'active', new Highlight(hit));
    return () => {
      CSS.highlights.delete(id);
      CSS.highlights.delete(id + 'active');
    };
  }, [hits, current, id, root]);
  if (current < 0) return null;
  return (
    <div className={css.matchBar}>
      <style>
        {'::highlight(' +
          id +
          '){background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent)}::highlight(' +
          id +
          'active){background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}'}
      </style>
      <span role="status">{t('standardsMatch', { count: hits.length, index: current + 1 })}</span>
      <Button
        size="sm"
        variant="ghost"
        disabled={hits.length === 1}
        onClick={() => select((current + hits.length - 1) % hits.length)}
      >
        {t('hitBack')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={hits.length === 1}
        onClick={() => select((current + 1) % hits.length)}
      >
        {t('hitNext')}
      </Button>
    </div>
  );
}
