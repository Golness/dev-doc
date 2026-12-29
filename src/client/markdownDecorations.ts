import { StreamLanguage } from '@codemirror/language';
import { javascript, typescript } from '@codemirror/legacy-modes/mode/javascript';
import { python } from '@codemirror/legacy-modes/mode/python';
import { java } from '@codemirror/legacy-modes/mode/clike';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';
import type { Node } from '@milkdown/prose/model';
import { Plugin } from '@milkdown/prose/state';
import { Decoration, DecorationSet } from '@milkdown/prose/view';
import { fileFormat } from '../shared/fileFormats';
import { codeLanguage } from './codeLanguages';
import css from './files.module.css';

const highlighter = tagHighlighter([
  { tag: [tags.keyword, tags.typeName, tags.propertyName, tags.attributeName], class: css.keyword },
  { tag: [tags.string, tags.special(tags.string)], class: css.literal },
  { tag: [tags.number, tags.bool, tags.null], class: css.number },
  { tag: tags.comment, class: css.comment },
]);

function languageFor(name: string) {
  const known = fileFormat('code.' + name).language;
  if (known) {
    const syntax = codeLanguage(known);
    return 'language' in syntax ? syntax.language : syntax;
  }
  switch (name) {
    case 'js':
    case 'javascript':
      return StreamLanguage.define(javascript);
    case 'ts':
    case 'typescript':
      return StreamLanguage.define(typescript);
    case 'py':
    case 'python':
      return StreamLanguage.define(python);
    case 'rs':
    case 'rust':
      return StreamLanguage.define(rust);
    case 'java':
      return StreamLanguage.define(java);
    case 'sh':
    case 'bash':
    case 'shell':
      return StreamLanguage.define(shell);
  }
}

// Decorations are view-only. Cache tokens by immutable ProseMirror block, never by document text.
export function markdownDecorations(clauses: boolean) {
  const cache = new WeakMap<Node, Array<{ from: number; to: number; name: string }>>();
  function decorate(doc: Node) {
    const ranges: Decoration[] = [];
    doc.descendants((node, position) => {
      if (!node.isTextblock) return true;
      let spans = cache.get(node);
      if (!spans) {
        const result: Array<{ from: number; to: number; name: string }> = [];
        if (
          node.type.name === 'code_block' &&
          typeof node.attrs.language === 'string' &&
          node.content.size <= 100000
        ) {
          const language = languageFor(node.attrs.language.toLowerCase());
          if (language)
            highlightTree(
              language.parser.parse(node.textContent),
              highlighter,
              (from, to, name) => {
                result.push({ from, to, name });
              },
            );
        } else if (clauses && node.type.name === 'heading') {
          const id = node.textContent.match(/^[a-z][\w-]*-\d+(?=\s|$)/i)?.[0];
          if (id) result.push({ from: 0, to: id.length, name: css.clauseId });
        }
        spans = result;
        cache.set(node, result);
      }
      for (const span of spans)
        ranges.push(
          Decoration.inline(position + 1 + span.from, position + 1 + span.to, { class: span.name }),
        );
      return false;
    });
    return DecorationSet.create(doc, ranges);
  }
  return new Plugin<DecorationSet>({
    state: {
      init: (_, state) => decorate(state.doc),
      apply: (transaction, previous) =>
        transaction.docChanged ? decorate(transaction.doc) : previous,
    },
    props: {
      decorations(state) {
        return this.getState(state);
      },
    },
  });
}
