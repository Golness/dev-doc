import { useReaderPreference } from './readerPreference';
import { stageImage, raster } from './draftImages';
import { EditorStatus } from './EditorStatus';
import { Icon } from './Icon';
import { Popover } from './Popover';
import { workspaceErrors } from '../shared/errors/workspace';
import {
  clipboardImages,
  readStoredImage,
  storeImages,
  type DocumentImages,
  type ReadStoredImage,
} from './markdownImages';
import { AppError } from '../shared/errors';
import { fileFormat } from '../shared/fileFormats';
import { matchesWritingType } from '../shared/documentNames';
import * as React from 'react';
import { createPortal } from 'react-dom';
import { DiscardDialog } from './Modal';
import type { DocumentEditorState } from './drafts';
import { errorText } from './errors';
import { Button } from './Controls';
import type { Translate } from './locale';
import { DocumentPreview } from './DocumentPreview';

/**
 * Edit a parent-owned snapshot and report saves only after a validated Worker response.
 * Mount a new instance for each file. Unmount aborts the request and suppresses UI completion,
 * but cannot undo a committed write; the parent owns draft retention and navigation guards.
 */
export function DocumentEditor({
  readText,
  positions,
  storedAt,
  path,
  t,
  toolbar,
  persist,
  readImage,
  stage = stageImage,
  onSaved,
  state,
  onStateChange,
  saveAction,
  moreActions,
  readOnly = false,
  onCancel,
}: {
  path: string;
  t: Translate;
  toolbar: HTMLElement | null;
  persist: (
    draft: DocumentEditorState,
    signal: AbortSignal,
  ) => Promise<{ text: string; expectedBranch?: string } | undefined>;
  readImage: ReadStoredImage;
  stage?: typeof stageImage;
  onSaved: (text: string, parse: boolean) => void;
  state: DocumentEditorState;
  onStateChange: (state: DocumentEditorState) => void;
  readOnly?: boolean;
  saveAction?: (props: {
    disabled: boolean;
    busyLabel?: string;
    onAction: (parse: boolean) => void;
  }) => React.ReactNode;
  moreActions?: (close: () => void) => React.ReactNode;
  onCancel?: () => void;
  readText?: React.Ref<() => string>;
  positions?: Map<string, number>;
  storedAt?: number;
}) {
  const live = React.useRef(state);
  live.current = state;
  const report = (value: DocumentEditorState) => {
    live.current = value;
    onStateChange(value);
  };
  const [imageBusy, setImageBusy] = React.useState(false);
  const { mode, saved, text: draft } = state;
  const busy = state.busy || readOnly;
  const [wide, setWide] = useReaderPreference('wide');
  const setMode = (mode: DocumentEditorState['mode']) =>
    report({ ...live.current, mode, text: readMarkdown.current?.() ?? live.current.text });
  const [error, setError] = React.useState('');
  const [reload, setReload] = React.useState(0);
  const [discard, setDiscard] = React.useState<'discard' | 'cancel' | null>(null);
  const pending = React.useRef(false);
  const readMarkdown = React.useRef<(() => string) | null>(null);
  React.useImperativeHandle(
    readText,
    () => () => readMarkdown.current?.() ?? live.current.text,
    [],
  );
  const owner = React.useRef<AbortController | null>(null);
  const dirty = draft !== saved;
  React.useEffect(() => {
    const controller = new AbortController();
    owner.current = controller;
    return () => controller.abort();
  }, []);
  React.useEffect(() => {
    const prevent = (event: BeforeUnloadEvent) => {
      if (dirty || busy) {
        event.preventDefault();
      }
    };
    window.addEventListener('beforeunload', prevent);
    return () => window.removeEventListener('beforeunload', prevent);
  }, [dirty, busy]);
  const { markdown, editable } = fileFormat(path);
  async function save(parse = true) {
    const signal = owner.current?.signal;
    if (
      readOnly ||
      !signal ||
      signal.aborted ||
      pending.current ||
      (!dirty && state.exists !== false)
    ) {
      return;
    }
    pending.current = true;
    setError('');
    let submitted = draft;
    try {
      if (mode === 'preview' && markdown && readMarkdown.current)
        submitted = readMarkdown.current();
      report({ ...state, text: submitted, busy: true });
      const result = await persist({ ...state, text: submitted }, signal);
      if (!signal.aborted) {
        if (!result) {
          // The owner already presents a conflict with actions for this exact draft.
          report({ ...live.current, busy: false });
          return;
        }
        const changed = live.current.text !== submitted;
        report({
          ...live.current,
          expectedBranch: result.expectedBranch,
          saved: result.text,
          text: changed ? live.current.text : result.text,
          images: changed ? live.current.images : undefined,
          busy: false,
          exists: true,
        });
        if (!changed) staged.current = {};
        submitted = result.text;
        if (!changed) setReload((value) => value + 1);
        onSaved(submitted, parse);
      }
    } catch (cause) {
      if (!signal.aborted) {
        report({ ...live.current, busy: false });
        setError(errorText(cause, t));
      }
    } finally {
      pending.current = false;
    }
  }
  const staged = React.useRef<Record<string, string>>({ ...state.images });
  const changeDraft = (text: string) =>
    report({ ...live.current, text, images: { ...staged.current } });
  // Keep a paste local to the document it started in, without exposing its workspace identity.
  const imageScope = React.useMemo(() => Symbol(), [path]);
  const images: DocumentImages = {
    scope: imageScope,
    read(source, signal) {
      const data = staged.current[source];
      if (typeof data === 'string') {
        const { bytes, ext } = raster(data);
        return Promise.resolve(
          new Blob([Uint8Array.from(bytes, (ch) => ch.charCodeAt(0))], {
            type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext),
          }),
        );
      }
      return readStoredImage(readImage, source, signal);
    },
    store: async (base64, signal) => {
      const source = await stage(base64, signal);
      signal.throwIfAborted();
      if (Object.values(staged.current).reduce((n, s) => n + s.length, base64.length) > 32000000)
        throw new AppError(workspaceErrors.imageTooLarge);
      staged.current[source] = base64;
      return source;
    },
    onBusy: (value) => {
      if (value) setError('');
      setImageBusy(value);
      report({ ...live.current, busy: value });
    },
    onError: (cause) => setError(errorText(cause, t)),
  };
  async function pasteSource(event: ClipboardEvent, from: number, to: number) {
    if (!markdown || !event.clipboardData) return;
    const files = clipboardImages(event.clipboardData);
    if (!files.length || live.current.busy) return;
    event.preventDefault();
    const signal = owner.current?.signal;
    if (!signal || signal.aborted) return;
    const original = live.current.text;
    images.onBusy(true);
    setError('');
    try {
      const sources = await storeImages(files, images, signal);
      if (signal.aborted) return;
      if (live.current.text !== original) throw new AppError(workspaceErrors.imagePasteChanged);
      changeDraft(
        original.slice(0, from) +
          sources.map((source) => `![](${source})`).join('\n\n') +
          original.slice(to),
      );
    } catch (cause) {
      if (!signal.aborted) images.onError(cause);
    } finally {
      if (!signal.aborted) images.onBusy(false);
    }
  }
  const actions = (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-pressed={mode === 'preview'}
        disabled={busy}
        onClick={() => {
          setMode('preview');
        }}
      >
        {t(markdown ? 'deskRich' : 'preview')}
      </Button>
      {editable && (
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={mode === 'edit'}
          disabled={busy}
          onClick={() => setMode('edit')}
        >
          {t(markdown ? 'deskCode' : 'editDocument')}
        </Button>
      )}

      {(moreActions || markdown) && (
        <Popover label={t('documentMore')} trigger={<Icon kind="more" size={16} />} width={224}>
          {(close) => (
            <>
              {markdown && mode === 'preview' && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t(wide ? 'deskReading' : 'deskFullWidth')}
                  aria-pressed={wide}
                  tooltip={t(wide ? 'deskReading' : 'deskFullWidth')}
                  onClick={() => {
                    setWide();
                    close();
                  }}
                >
                  <Icon kind="expand" size={16} />
                  {t(wide ? 'deskReading' : 'deskFullWidth')}
                </Button>
              )}

              {moreActions?.(close)}
            </>
          )}
        </Popover>
      )}
      {editable &&
        saveAction?.({
          disabled: busy || (!dirty && state.exists !== false),
          busyLabel: imageBusy
            ? t('imageImporting')
            : busy && !readOnly
              ? t('savingDocument')
              : undefined,
          onAction: (parse) => void save(parse),
        })}
      {editable && !saveAction && (
        <Button
          variant="primary"
          size="sm"
          disabled={busy || (!dirty && state.exists !== false)}
          onClick={() => {
            void save();
          }}
        >
          {t(imageBusy ? 'imageImporting' : state.busy ? 'savingDocument' : 'save')}
        </Button>
      )}
      {dirty && !readOnly && (
        <Button size="sm" tone="danger" disabled={busy} onClick={() => setDiscard('discard')}>
          {t('discardChanges')}
        </Button>
      )}
      {onCancel && (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => (dirty ? setDiscard('cancel') : onCancel())}
        >
          {t('cancel')}
        </Button>
      )}
    </>
  );
  return (
    <>
      {toolbar && createPortal(actions, toolbar)}
      <EditorStatus
        storedAt={storedAt}
        path={path}
        text={draft}
        dirty={dirty}
        busy={state.busy}
        t={t}
      />
      <DocumentPreview
        leftOutline={matchesWritingType(path, 'design')}
        wide={wide}
        positions={positions}
        path={path}
        t={t}
        mode={mode}
        saved={saved}
        draft={draft}
        busy={busy}
        imageBusy={imageBusy}
        images={images}
        readMarkdown={readMarkdown}
        reload={reload}
        onSave={() => void save()}
        onChange={changeDraft}
        onPaste={(event, from, to) => void pasteSource(event, from, to)}
        error={error}
      />
      {discard && (
        <DiscardDialog
          t={t}
          blockedReason={busy ? t('entryProtected') : undefined}
          onCancel={() => setDiscard(null)}
          onDiscard={() => {
            staged.current = {};
            report({ ...state, text: saved, images: undefined });
            setReload((value) => value + 1);
            setDiscard(null);
            setError('');
            if (discard === 'cancel') onCancel?.();
          }}
        />
      )}
    </>
  );
}
