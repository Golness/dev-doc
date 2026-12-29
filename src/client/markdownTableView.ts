import type { NodeViewConstructor } from '@milkdown/prose/view';
import type { Translate } from './locale';
import { editorAction, copyText } from './editorAction';
import css from './files.module.css';

/** The editable model owns only the rows. Buttons and enlarged snapshots never enter Markdown. */
export function markdownTableView(
  translate: () => Translate,
  show: (rows: string[][]) => void,
): NodeViewConstructor {
  return () => {
    const dom = document.createElement('div');
    dom.className = css.tableBlock;
    const actions = document.createElement('div');
    actions.className = css.contentTools;
    actions.contentEditable = 'false';
    const scroll = document.createElement('div');
    scroll.className = css.tableScroll;
    const table = document.createElement('table');
    const body = table.createTBody();
    const rows = () =>
      Array.from(body.rows, (row) => Array.from(row.cells, (cell) => cell.innerText));
    const t = translate();
    const copy = editorAction(
      t('deskCopyTable'),
      () =>
        void copyText(
          copy,
          rows()
            .map((row) => row.map((value) => value.replace(/[\t\r\n]/g, ' ')).join('\t'))
            .join('\n'),
          t,
        ),
    );
    actions.append(
      copy,
      editorAction(t('deskTable'), () => show(rows())),
    );
    scroll.append(table);
    dom.append(actions, scroll);
    return {
      dom,
      contentDOM: body,
      stopEvent: (event) => event.target instanceof Node && actions.contains(event.target),
      ignoreMutation: (mutation) =>
        mutation.type !== 'selection' && !body.contains(mutation.target),
    };
  };
}
