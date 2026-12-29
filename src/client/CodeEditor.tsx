import type { Translate } from './locale';
import * as React from 'react';
import { basicSetup, EditorView } from 'codemirror';
import type { EditorBookmark } from './markdownSelection';
import { Compartment, EditorState, StateEffect, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting, indentUnit } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { EditorLanguage } from './codeLanguages';
import { codeLanguage } from './codeLanguages';
import css from './files.module.css';

const phrases = {
  Find: 'codeFind',
  Replace: 'codeReplace',
  next: 'codeNext',
  previous: 'codePrevious',
  all: 'codeAll',
  'match case': 'codeMatchCase',
  regexp: 'codeRegexp',
  'by word': 'codeWholeWord',
  replace: 'codeReplaceNext',
  'replace all': 'codeReplaceAll',
  close: 'codeClose',
  'Go to line': 'codeGoToLine',
  go: 'codeGo',
  'Fold line': 'codeFoldLine',
  'Unfold line': 'codeUnfoldLine',
  'folded code': 'codeFoldedCode',
  unfold: 'codeUnfold',
  'Folded lines': 'codeFoldedLines',
  'Unfolded lines': 'codeUnfoldedLines',
  to: 'codeTo',
  'current match': 'codeCurrentMatch',
  'on line': 'codeOnLine',
  'replaced match on line $': 'codeReplacedLine',
  'replaced $ matches': 'codeReplacedCount',
};

const highlight = HighlightStyle.define([
  { tag: [tags.heading, tags.strong], fontWeight: '600', color: 'var(--dsw-alias-label-primary)' },
  { tag: [tags.special(tags.variableName), tags.link], color: 'var(--dsw-alias-link)' },
  { tag: tags.keyword, color: 'var(--dsw-alias-link)' },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: 'var(--dsw-alias-state-success-primary)',
  },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--dsw-alias-state-error-secondary)' },
  { tag: tags.comment, color: 'var(--dsw-alias-label-secondary)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.propertyName, tags.attributeName], color: 'var(--dsw-alias-link)' },
]);

export interface SourceMemory {
  state?: EditorState;
}

/** One view owns history and listeners. External saves update text without echoing a user edit. */
export function CodeEditor({
  text,
  t,
  language,
  editable,
  label,
  onChange,
  onSave,
  onReady,
  onPaste,
  insert,
  jumpToLine,
  variables,
  bookmark,
  memory,
  dark,
}: {
  text: string;
  t: Translate;
  language: EditorLanguage;
  onPaste?: (event: ClipboardEvent, from: number, to: number) => void;
  jumpToLine?: React.MutableRefObject<((line: number) => void) | null>;
  insert?: React.MutableRefObject<((token: string) => void) | null>;
  variables?: readonly string[];
  bookmark?: EditorBookmark;
  memory?: SourceMemory;
  editable: boolean;
  label: string;
  dark: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  onReady?: (scroller: HTMLElement) => void;
}) {
  const root = React.useRef<HTMLDivElement>(null);
  const view = React.useRef<EditorView>(undefined);
  const [config] = React.useState(() => new Compartment());
  const latest = React.useRef({
    text,
    editable,
    label,
    onChange,
    onSave,
    onReady,
    onPaste,
    dark,
    t,
  });
  latest.current = { text, editable, label, onChange, onSave, onReady, onPaste, dark, t };
  const syncing = React.useRef(false);
  function options() {
    const current = latest.current;
    return [
      EditorState.phrases.of(
        Object.fromEntries(
          Object.entries(phrases).map(([phrase, key]) => [phrase, current.t(key)]),
        ),
      ),
      EditorState.readOnly.of(!current.editable),
      EditorView.editable.of(current.editable),
      EditorView.contentAttributes.of({
        'aria-label': current.label,
        'aria-readonly': String(!current.editable),
        tabindex: '0',
      }),
      EditorView.theme({}, { dark: current.dark }),
    ];
  }
  React.useLayoutEffect(() => {
    if (!root.current) return;
    const initial = latest.current.text;
    const extensions: Extension[] = [
      basicSetup,
      language === 'markdown' || language === 'prompt' ? EditorView.lineWrapping : [],
      variables
        ? EditorState.languageData.of(() => [
            {
              autocomplete: (context: {
                matchBefore: (exp: RegExp) => { from: number } | null;
              }) => {
                const word = context.matchBefore(/\{\w*$/);
                if (!word) return null;
                return {
                  from: word.from,
                  options: variables.map((name) => ({ label: '{' + name + '}' })),
                };
              },
            },
          ])
        : [],
      EditorView.domEventHandlers({
        paste(event, view) {
          const handle = latest.current.onPaste;
          if (!handle || !latest.current.editable) return false;
          const { from, to } = view.state.selection.main;
          handle(event, view.state.sliceDoc(0, from).length, view.state.sliceDoc(0, to).length);
          return event.defaultPrevented;
        },
      }),
      config.of(options()),
      codeLanguage(language),
      syntaxHighlighting(highlight),
      EditorState.lineSeparator.of(initial.includes('\r\n') ? '\r\n' : '\n'),
      indentUnit.of(initial.match(/^(\t+| +)\S/m)?.[1] ?? '  '),
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            if (latest.current.editable) latest.current.onSave();
            return true;
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !syncing.current) latest.current.onChange(update.state.sliceDoc());
      }),
      EditorView.theme({
        '&': {
          height: '100%',
          color: 'var(--dsw-alias-label-primary)',
          backgroundColor: 'var(--dsw-alias-bg-base)',
          fontSize: '13px',
        },
        '.cm-scroller': {
          overflow: 'auto',
          fontFamily:
            language === 'prompt'
              ? 'var(--dsw-font-family,system-ui,sans-serif)'
              : 'var(--ds-font-family-code,ui-monospace,monospace)',
          lineHeight: '1.7',
        },
        '.cm-content': { padding: '16px 0', caretColor: 'var(--dsw-alias-label-primary)' },
        '.cm-gutters': {
          backgroundColor: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-label-secondary)',
          borderColor: 'var(--dsw-alias-border-l1)',
        },
        '.cm-activeLine,.cm-activeLineGutter': {
          backgroundColor: 'var(--dsw-alias-interactive-bg-hover)',
        },
        '.cm-selectionBackground,&.cm-focused .cm-selectionBackground,::selection': {
          backgroundColor: 'var(--dsw-alias-interactive-bg-active)',
        },
        '.cm-cursor': { borderLeftColor: 'var(--dsw-alias-label-primary)' },
        '.cm-search': {
          fontFamily: 'var(--dsw-font-family,system-ui,sans-serif)',
          fontSize: '13px',
          lineHeight: '20px',
        },
        '.cm-button,.cm-textfield': {
          font: 'inherit',
          color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-layer-1)',
          border: '0.5px solid var(--dsw-alias-border-l3)',
          borderRadius: '4px',
          boxSizing: 'border-box',
          minHeight: '28px',
        },
        '@media (hover: hover)': {
          '.cm-button:hover': { background: 'var(--dsw-alias-interactive-bg-hover)' },
        },
        '.cm-panels,.cm-tooltip': {
          fontFamily: 'var(--dsw-font-family,system-ui,sans-serif)',
          backgroundColor: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-label-primary)',
          borderColor: 'var(--dsw-alias-border-l1)',
        },
      }),
    ];
    const previous = memory?.state;
    const at = (pos: number) => initial.slice(0, pos).replaceAll('\r\n', '\n').length;
    const selection = bookmark?.selection && {
      anchor: at(bookmark.selection.anchor),
      head: at(bookmark.selection.head),
    };
    // Treat edits made in rich mode as one undoable source transaction.
    let state = previous?.update({ effects: StateEffect.reconfigure.of(extensions) }).state;
    if (!state) state = EditorState.create({ doc: bookmark?.prior ?? initial, extensions });
    if (state.sliceDoc() !== initial)
      state = state.update({ changes: { from: 0, to: state.doc.length, insert: initial } }).state;
    if (selection) state = state.update({ selection }).state;
    const instance = new EditorView({ parent: root.current, state });
    view.current = instance;
    if (jumpToLine)
      jumpToLine.current = (line) => {
        const anchor = instance.state.doc.line(line).from;
        instance.dispatch({
          selection: { anchor },
          effects: EditorView.scrollIntoView(anchor, { y: 'start' }),
        });
        instance.focus();
      };
    if (insert)
      insert.current = (token) => {
        if (!latest.current.editable) return;
        instance.dispatch(instance.state.replaceSelection(token), { scrollIntoView: true });
        instance.focus();
      };
    latest.current.onReady?.(instance.scrollDOM);
    return () => {
      if (jumpToLine) jumpToLine.current = null;
      if (insert) insert.current = null;
      view.current = undefined;
      if (memory) memory.state = instance.state;
      if (bookmark) {
        const { anchor, head } = instance.state.selection.main;
        bookmark.selection = {
          anchor: instance.state.sliceDoc(0, anchor).length,
          head: instance.state.sliceDoc(0, head).length,
        };
      }
      instance.destroy();
    };
  }, [language, config, insert, jumpToLine, variables, bookmark, memory]);
  React.useLayoutEffect(() => {
    const instance = view.current;
    if (!instance) return;
    syncing.current = true;
    try {
      instance.dispatch({
        effects: config.reconfigure(options()),
        ...(instance.state.sliceDoc() !== text
          ? { changes: { from: 0, to: instance.state.doc.length, insert: text } }
          : {}),
      });
    } finally {
      syncing.current = false;
    }
  }, [text, editable, label, dark, config, t]);
  return <div ref={root} className={css.codeEditor} />;
}
