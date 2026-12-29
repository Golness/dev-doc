import { TextSelection, type Command } from '@milkdown/prose/state';
import { selectionMap, type EditorBookmark } from './markdownSelection';
import { closeHistory, history, undo, redo } from '@milkdown/prose/history';
import { keymap } from '@milkdown/prose/keymap';
import { markdownDecorations } from './markdownDecorations';
import { DefaultsContext } from './DefaultsContext';
import { imagePaste } from './imagePaste';
import type { DocumentImages } from './markdownImages';
import { AssetViewer, type Gallery } from './AssetViewer';
import * as React from 'react';
import {
  Editor,
  rootCtx,
  defaultValueCtx,
  editorViewOptionsCtx,
  editorStateOptionsCtx,
  editorViewCtx,
  serializerCtx,
  parserCtx,
  nodeViewCtx,
} from '@milkdown/core';
import { commonmark, linkSchema } from '@milkdown/preset-commonmark';
import { gfm } from '@milkdown/preset-gfm';
import { listener, listenerCtx } from '@milkdown/plugin-listener';
import type { Translate } from './locale';
import { ReaderSearch } from './ReaderSearch';
import { DocumentOutline, type OutlineState } from './DocumentOutline';
import css from './files.module.css';
import { markdownTableView } from './markdownTableView';
import { Modal } from './Modal';
import { markdownCodeBlockView } from './MarkdownCodeBlockView';
import { markdownImageView } from './markdownImageView';

/**
 * The editor owns its DOM and teardown; React owns only the surrounding mount point.
 * text initializes one instance and is not synchronized later: remount with a new key after
 * save, discard or file replacement. editable and onChange remain live during that instance.
 * Cleanup chains destruction after creation settles, including unmount during initialization.
 */
export function MarkdownEditor({
  text,
  editable,
  onLink,
  markClauses = false,
  bookmark,
  onReady,
  outline,
  leftOutline,
  outlineFooter,
  onHeading,
  onChange,
  readDraft,
  images,
  readImage = images?.read,
  dark,
  t,
}: {
  text: string;
  onLink?: (href: string) => void;
  markClauses?: boolean;
  bookmark?: EditorBookmark;
  onReady?: (root: HTMLElement) => void;
  outline?: OutlineState;
  leftOutline?: boolean;
  outlineFooter?: React.ReactNode;
  onHeading?: (index: number) => void;
  dark: boolean;
  t: Translate;
} & (
  | {
      editable: false;
      onChange?: never;
      readDraft?: never;
      images?: never;
      readImage?: DocumentImages['read'];
    }
  | {
      editable: boolean;
      onChange: (text: string) => void;
      readDraft: React.MutableRefObject<(() => string) | null>;
      images: DocumentImages;
      readImage?: never;
    }
)) {
  const [gallery, setGallery] = React.useState<Gallery>();
  const [table, setTable] = React.useState<string[][]>();
  const root = React.useRef<HTMLDivElement>(null);
  const { editor } = React.useContext(DefaultsContext);
  const latest = React.useRef({
    editable,
    onLink,
    onReady,
    onChange,
    images,
    readImage,
    dark,
    t,
    editor,
  });
  latest.current = { editable, onLink, onReady, onChange, images, readImage, dark, t, editor };
  const diagramRenderers = React.useRef(new Set<() => void>());
  const diagramSourceLabel = t('diagramSource');
  const instance = React.useRef<Editor | null>(null);
  const searchField = React.useRef<HTMLInputElement>(null);
  const [search, showSearch] = React.useState<'find' | 'replace'>();
  const [error, setError] = React.useState(false);
  React.useEffect(() => {
    const element = root.current;
    if (!element) {
      return;
    }
    let disposed = false;
    const prior = bookmark?.prior;
    let readText: (() => string) | undefined;
    const editor = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, element);
        ctx.set(defaultValueCtx, text);
        ctx.update(editorViewOptionsCtx, (value) => ({
          ...value,
          editable: () => latest.current.editable,
          attributes: {
            role: 'textbox',
            'aria-label': t('documentContent'),
            'aria-multiline': 'true',
          },
          handleClickOn: (_view, _position, node) => node.type.name === 'image',
          handleDOMEvents: {
            blur: () => {
              const read = readDraft?.current;
              if (!disposed && read && latest.current.editable) latest.current.onChange?.(read());
              return false;
            },
            keydown: (_view, event) => {
              if (
                event.key !== 'Enter' ||
                !latest.current.onLink ||
                !(event.target instanceof HTMLAnchorElement)
              )
                return false;
              event.preventDefault();
              latest.current.onLink(event.target.dataset.linkTarget ?? '');
              return true;
            },
            click: (_view, event) => {
              const link = event.target instanceof Element && event.target.closest('a');
              if (link) {
                event.preventDefault();
                latest.current.onLink?.(link.dataset.linkTarget ?? '');
                return true;
              }
              return false;
            },
          },
        }));
        ctx.update(editorStateOptionsCtx, (configure) => (options) => {
          const state = configure(options);
          const whenEditable =
            (command: Command): Command =>
            (state, dispatch, view) =>
              latest.current.editable && command(state, dispatch, view);
          const editing = onChange
            ? [
                history(),
                keymap({
                  'Mod-z': whenEditable(undo),
                  'Mod-y': whenEditable(redo),
                  'Shift-Mod-z': whenEditable(redo),
                }),
              ]
            : [];
          return {
            ...state,
            plugins: [markdownDecorations(markClauses), ...editing, ...(state.plugins ?? [])],
          };
        });
        if (images) {
          const paste = imagePaste(() => latest.current.images ?? images);
          ctx.update(editorStateOptionsCtx, (configure) => (options) => {
            const state = configure(options);
            return { ...state, plugins: [paste, ...(state.plugins ?? [])] };
          });
        }
        // Diagrams preserve editable source; attachments use authenticated local raster URLs.
        ctx.update(nodeViewCtx, (views) =>
          views.concat([
            ['table', markdownTableView(() => latest.current.t, setTable)],
            ['code_block', markdownCodeBlockView(() => latest.current, diagramRenderers.current)],
            ['image', markdownImageView(() => latest.current)],
          ]),
        );
        ctx.get(listenerCtx).markdownUpdated((_ctx, markdown) => {
          if (!disposed && latest.current.editable) {
            latest.current.onChange?.(readText?.() ?? markdown);
          }
        });
      })
      .use(commonmark)
      .use(gfm)
      .use(listener)
      .use(
        linkSchema.extendSchema((previous) => (ctx) => ({
          ...previous(ctx),
          toDOM: (mark) => [
            'a',
            {
              ...(latest.current.onLink ? { role: 'link', tabindex: '0' } : {}),
              'data-link-target': typeof mark.attrs.href === 'string' ? mark.attrs.href : '',
              'data-devdoc-tip': typeof mark.attrs.href === 'string' ? mark.attrs.href : undefined,
              // Preserve link metadata in Markdown without exposing executable or remote navigation.
            },
            0,
          ],
        })),
      );
    // Creation and destruction form one owned chain, including unmount during creation.
    const created = editor.create().then((value) => {
      if (!disposed) {
        instance.current = value;
        // Seed one real undo event for a source edit without displaying the earlier document.
        if (onChange && prior !== undefined && prior !== text)
          value.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            const current = view.state;
            const before = ctx.get(parserCtx)(prior);
            if (!before || current.doc.eq(before)) return;
            const base = current.apply(
              current.tr
                .replaceWith(0, current.doc.content.size, before.content)
                .setMeta('addToHistory', false),
            );
            const restore = base.tr.replaceWith(0, base.doc.content.size, current.doc.content);
            restore.setSelection(current.selection.getBookmark().resolve(restore.doc));
            const restored = base.apply(restore);
            view.updateState(restored.apply(closeHistory(restored.tr)));
          });
        const selection = bookmark?.selection;
        if (selection)
          value.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            const mapping = selectionMap(view.state.doc, text);
            const anchor = mapping.rich(selection.anchor),
              head = mapping.rich(selection.head);
            if (anchor && head)
              view.dispatch(
                view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head)),
              );
          });
        latest.current.onReady?.(element);
        if (readDraft) {
          // Milkdown delivers change notifications later. A save must read the current transaction.
          const initial = value.action((ctx) => ctx.get(editorViewCtx).state.doc);
          // Typing needs the serialized text only. Map selections on explicit reads or blur.
          const read = (remember: boolean) =>
            value.action((ctx) => {
              const { doc: current, selection } = ctx.get(editorViewCtx).state;
              const source = current.eq(initial) ? text : ctx.get(serializerCtx)(current);
              if (remember && bookmark) {
                const mapping = selectionMap(current, source);
                bookmark.selection = {
                  anchor: mapping.raw(selection.anchor),
                  head: mapping.raw(selection.head),
                };
              }
              return source;
            });
          readText = () => read(false);
          readDraft.current = () => read(true);
        }
      }
      return value;
    });
    void created.catch(() => {
      if (!disposed) {
        setError(true);
      }
    });
    return () => {
      disposed = true;
      instance.current = null;
      if (readDraft) readDraft.current = null;
      void created
        .catch(() => undefined)
        .then(() => editor.destroy())
        .catch(() => {
          console.error('DevDoc editor cleanup failed');
        });
    };
  }, [readDraft]);
  React.useEffect(() => {
    instance.current?.action((ctx) =>
      ctx.get(editorViewCtx).setProps({
        editable: () => latest.current.editable,
      }),
    );
  }, [editable]);
  React.useEffect(() => {
    for (const render of diagramRenderers.current) render();
  }, [dark, diagramSourceLabel]);
  return (
    <div
      className={css.reader}
      onKeyDownCapture={(event) => {
        if (event.nativeEvent.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey)
          return;
        const key = event.key.toLowerCase();
        if (key !== 'f' && !(key === 'h' && editable)) return;
        event.preventDefault();
        event.stopPropagation();
        showSearch(key === 'h' ? 'replace' : 'find');
        searchField.current?.select();
      }}
    >
      {search && root.current && (
        <ReaderSearch
          input={searchField}
          t={t}
          root={root.current}
          close={() => {
            showSearch(undefined);
            instance.current?.action((ctx) => ctx.get(editorViewCtx).focus());
          }}
          replace={
            search === 'replace' && editable
              ? (range, value) =>
                  instance.current?.action((ctx) => {
                    const view = ctx.get(editorViewCtx);
                    const from = view.posAtDOM(range.startContainer, range.startOffset);
                    const to = view.posAtDOM(range.endContainer, range.endOffset);
                    if (view.state.doc.textBetween(from, to) === range.toString())
                      view.dispatch(view.state.tr.insertText(value, from, to));
                  })
              : undefined
          }
        />
      )}
      {gallery && <AssetViewer gallery={gallery} t={t} close={() => setGallery(undefined)} />}
      <div
        data-document-scroll
        className={css.markdown}
        onClick={(event) => {
          const target = event.target;
          if (!(target instanceof HTMLImageElement) || !target.hasAttribute('data-asset')) return;
          const nodes = Array.from(
            event.currentTarget.querySelectorAll<HTMLImageElement>('img[data-asset]'),
          );
          setGallery({
            index: nodes.indexOf(target),
            items: nodes.map((img) => ({
              url: img.src,
              alt: img.alt,
              diagram: img.dataset.asset === 'diagram',
            })),
          });
        }}
      >
        {error && <p role="alert">{t('editorFailed')}</p>}
        <div ref={root} />
      </div>
      {table && (
        <Modal title={t('deskTable')} t={t} size="widePicker" onClose={() => setTable(undefined)}>
          <div className={css.tableViewer}>
            <table>
              <tbody>
                {table.map((row, i) => (
                  <tr key={i}>
                    {row.map((value, j) =>
                      i ? <td key={j}>{value}</td> : <th key={j}>{value}</th>,
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}
      <DocumentOutline
        left={leftOutline}
        footer={outlineFooter}
        state={outline}
        onHeading={onHeading}
        root={root}
        t={t}
      />
    </div>
  );
}
