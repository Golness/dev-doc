import * as React from 'react';
import { fileFormat } from '../shared/fileFormats';
import { readStoredImage, type DocumentImages, type ReadStoredImage } from './markdownImages';
import type { Translate } from './locale';
import { StateGuide } from './StateGuide';
import type { EditorBookmark } from './markdownSelection';
import { CodeEditor, type SourceMemory } from './CodeEditor';
import { DocumentOutline } from './DocumentOutline';
import { MarkdownEditor } from './MarkdownEditor';
import { HtmlPreview, previewDocument } from './HtmlPreview';
import { usePreviewTheme } from './usePreviewTheme';
import css from './files.module.css';

/** A saved snapshot has no draft, paste handler or writable editor session. */
export function MarkdownReader({
  path,
  text,
  wide,
  positions,
  readImage,
  leftOutline,
  t,
}: {
  path: string;
  text: string;
  wide: boolean;
  positions?: Map<string, number>;
  readImage: ReadStoredImage;
  leftOutline?: boolean;
  t: Translate;
}) {
  const { root, dark } = usePreviewTheme();
  const location = JSON.stringify([path, 'preview']);
  return (
    <div className={css.container}>
      <div className={css.document}>
        <div
          className={css.preview}
          data-wide={wide}
          ref={root}
          onScrollCapture={({ target }) => {
            if (target instanceof window.HTMLElement && target.hasAttribute('data-document-scroll'))
              positions?.set(location, target.scrollTop);
          }}
        >
          <MarkdownEditor
            leftOutline={leftOutline}
            editable={false}
            text={text}
            dark={dark}
            t={t}
            readImage={(source, signal) => readStoredImage(readImage, source, signal)}
            onReady={(element) => {
              if (element.parentElement)
                element.parentElement.scrollTop = positions?.get(location) ?? 0;
            }}
          />
        </div>
      </div>
    </div>
  );
}

export function DocumentPreview({
  path,
  leftOutline,
  outlineFooter,
  wide,
  positions,
  t,
  mode,
  saved,
  draft,
  busy,
  imageBusy,
  images,
  readMarkdown,
  reload,
  onSave,
  onChange,
  onPaste,
  error,
}: {
  path: string;
  leftOutline?: boolean;
  outlineFooter?: React.ReactNode;
  wide?: boolean;
  positions?: Map<string, number>;
  t: Translate;
  mode: 'preview' | 'edit';
  saved: string;
  draft: string;
  busy: boolean;
  imageBusy: boolean;
  images: DocumentImages;
  readMarkdown: React.MutableRefObject<(() => string) | null>;
  reload: number;
  onSave: () => void;
  onChange: (text: string) => void;
  onPaste: (event: ClipboardEvent, from: number, to: number) => void;
  error: string;
}) {
  const sourceReader = React.useRef<HTMLDivElement>(null);
  const jumpToLine = React.useRef<((line: number) => void) | null>(null);
  const { root, dark, palette } = usePreviewTheme();
  const { extension: ext, markdown, language, plainText } = fileFormat(path);
  const rendered = ext === 'html' || ext === 'htm';
  const srcDoc = React.useMemo(
    () => (rendered && saved ? previewDocument(saved, false, dark, palette) : ''),
    [saved, dark, rendered, palette],
  );
  const bookmark = React.useMemo<EditorBookmark>(() => ({ latest: draft }), [path, reload]);
  function trackEdit(value: string) {
    if (markdown && value !== bookmark.latest) {
      bookmark.prior = bookmark.latest;
      bookmark.latest = value;
    }
    onChange(value);
  }
  const history = React.useMemo<SourceMemory>(() => ({}), [path, reload]);
  const location = JSON.stringify([path, mode]);
  const restore = React.useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;
      const target = markdown ? bookmark.scroll : undefined;
      if (target === undefined) element.scrollTop = positions?.get(location) ?? 0;
      else element.scrollTop = target * Math.max(0, element.scrollHeight - element.clientHeight);
    },
    [positions, location, bookmark, markdown],
  );
  function remember(event: React.UIEvent<HTMLDivElement>) {
    const element = event.target;
    if (
      element instanceof window.HTMLElement &&
      element.matches('[data-document-scroll],.cm-scroller')
    ) {
      positions?.set(location, element.scrollTop);
      if (markdown && element.scrollHeight > element.clientHeight)
        bookmark.scroll = element.scrollTop / (element.scrollHeight - element.clientHeight);
    }
  }
  let invalidJson = false;
  if (ext === 'json') {
    try {
      JSON.parse(draft);
    } catch {
      invalidJson = true;
    }
  }
  let preview: React.ReactNode = draft ? (
    <pre ref={restore} data-document-scroll className={css.source} data-plain={plainText}>
      {plainText ? draft : <code>{draft}</code>}
    </pre>
  ) : (
    <StateGuide kind="select" title={t('emptyFile')} />
  );
  // Minimal webviews without layout observers keep the plain text editing path.
  const source =
    markdown && mode === 'edit' && typeof window.ResizeObserver === 'function'
      ? 'markdown'
      : language;
  if (source) {
    preview = (
      <CodeEditor
        jumpToLine={leftOutline ? jumpToLine : undefined}
        bookmark={markdown ? bookmark : undefined}
        memory={markdown ? history : undefined}
        onReady={restore}
        text={draft}
        t={t}
        language={source}
        onPaste={markdown ? onPaste : undefined}
        editable={mode === 'edit' && !busy}
        label={t('documentContent')}
        onChange={trackEdit}
        onSave={onSave}
        dark={dark}
      />
    );
    if (leftOutline && markdown)
      preview = (
        <div className={css.reader} ref={sourceReader}>
          <DocumentOutline
            root={sourceReader}
            t={t}
            left
            footer={outlineFooter}
            source={{ text: draft, jump: (line) => jumpToLine.current?.(line) }}
          />
          {preview}
        </div>
      );
  } else if (mode === 'edit') {
    preview = (
      <textarea
        ref={restore}
        data-document-scroll
        className={css.editor}
        data-plain={plainText}
        aria-label={t('documentContent')}
        value={draft}
        spellCheck={false}
        disabled={busy}
        onPaste={(event) =>
          onPaste(
            event.nativeEvent,
            event.currentTarget.selectionStart,
            event.currentTarget.selectionEnd,
          )
        }
        onChange={(event) => onChange(event.target.value)}
      />
    );
  } else if (markdown) {
    preview = (
      <MarkdownEditor
        leftOutline={leftOutline}
        outlineFooter={outlineFooter}
        bookmark={bookmark}
        onReady={(element) => restore(element.parentElement)}
        key={`preview-${reload}`}
        readDraft={readMarkdown}
        text={draft}
        editable={!busy || imageBusy}
        images={images}
        dark={dark}
        onChange={trackEdit}
        t={t}
      />
    );
  } else if (rendered && saved) {
    preview = <HtmlPreview path={path} source={srcDoc} />;
  }
  return (
    <div
      className={css.preview}
      onScrollCapture={remember}
      data-wide={wide}
      ref={root}
      aria-busy={busy}
    >
      {error && (
        <p role="alert" className={css.editorFeedback}>
          {error}
        </p>
      )}
      {invalidJson && <p role="status">{t('invalidJson')}</p>}
      {preview}
    </div>
  );
}
