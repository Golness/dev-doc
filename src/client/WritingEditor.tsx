import { writingProgressLabels } from './writingProgress';
import * as React from 'react';
import { MAX_WRITING_INSTRUCTION_CHARS, type WritingInput } from '../shared/writing';
import { errorText, writingFailure } from './errors';
import { WritingContext, type WritingProps } from './writingDrafts';
import { WorkspaceDocument } from './WorkspaceDocument';
import { AgentRunStatus } from './AgentRunStatus';
import { Icon } from './Icon';
import { ActionBar } from './ActionBar';
import { Button, TextArea } from './Controls';
import { Modal } from './Modal';
import { TextDiff } from './TextDiff';
import css from './files.module.css';

const empty: NonNullable<WritingProps['useWriting']> = (select) => select(new Map());
type Preview = React.ComponentProps<typeof WorkspaceDocument>;

export function WritingEditor({
  docType,
  documentKey,
  workspacePath,
  ...props
}: Preview & {
  docType: WritingInput['docType'];
  documentKey: string;
  workspacePath: string;
}) {
  const { writing, useWriting = empty } = React.useContext(WritingContext);
  const { workspaceId, t, state, onStateChange } = props;
  const key = documentKey;
  const entry = useWriting((entries) => entries.get(key));
  const read = React.useRef<(() => string) | null>(null);
  const [dropping, setDropping] = React.useState(false);
  const [error, setError] = React.useState('');
  const instruction = entry?.instruction ?? '';
  const reviewing = entry?.phase === 'review' && entry.open;
  const applying = React.useRef<{ review: typeof entry; text: string }>(undefined);
  // The external review store can notify before React commits the controlled draft.
  // Mount the editor only after its initial text is the accepted revision.
  React.useLayoutEffect(() => {
    const pending = applying.current;
    if (!pending) return;
    if (pending.review !== entry || entry?.phase !== 'review') {
      applying.current = undefined;
    } else if (state.text === pending.text) {
      applying.current = undefined;
      writing?.review(key, entry, 'dismiss');
    }
  }, [entry, key, state.text, writing]);
  const wasReviewing = React.useRef(false);
  const notes = React.useRef<HTMLTextAreaElement>(null);
  const resume = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (wasReviewing.current && !reviewing) {
      (resume.current?.querySelector('button') ?? notes.current)?.focus();
    }
    wasReviewing.current = reviewing;
  }, [reviewing]);
  if (reviewing) {
    const { source, comparison, missingSkill } = entry;
    const stale =
      props.conflict ||
      source.text !== state.text ||
      source.saved !== state.saved ||
      (source.exists !== false) !== (state.exists !== false);
    return (
      <TextDiff
        fileName={props.path}
        comparison={comparison}
        beforeLabel={t('writingOriginal')}
        afterLabel={t('writingProposed')}
        t={t}
        overview={
          missingSkill && <p role="status">{t('writingNoSkill', { name: missingSkill })}</p>
        }
        onBack={() => writing?.review(key, entry, 'back')}
        review={{
          help: t('writingReviewHelp'),
          blocked: stale ? t('writingStale') : undefined,
          onChange: (next) => writing?.review(key, entry, next),
          onComplete: (text) => {
            if (stale || state.busy || applying.current) return;
            if (text === state.text) {
              writing?.review(key, entry, 'dismiss');
              return;
            }
            applying.current = { review: entry, text };
            onStateChange({ ...state, text });
          },
        }}
      />
    );
  }
  function submit() {
    if (!writing || state.busy || entry?.phase === 'running') return;
    setError('');
    try {
      const content = read.current?.() ?? state.text;
      if (entry?.phase === 'review') {
        if (content !== state.text) onStateChange({ ...state, text: content });
        writing.review(key, entry, 'resume');
        return;
      }
      if (!content.trim()) return;
      const source = { ...state, text: content };
      if (content !== state.text) onStateChange(source);
      void writing
        .start(
          key,
          source,
          { workspaceId, docType, instruction, content },
          {
            workspacePath,
            projectPath: props.projectPath,
            directory: props.directory,
            path: props.path,
          },
        )
        .catch((cause) => setError(errorText(cause, t)));
    } catch (cause) {
      setError(errorText(cause, t));
    }
  }
  const running = entry?.phase === 'running';
  return (
    <>
      <WorkspaceDocument
        {...props}
        workspacePath={workspacePath}
        readText={read}
        readOnly={entry?.phase === 'running'}
      />
      {entry?.phase === 'review' && (
        <div ref={resume}>
          <ActionBar placement="page">
            <Button disabled={state.busy} onClick={submit}>
              {t('writingResume')}
            </Button>
            <Button tone="danger" disabled={state.busy} onClick={() => setDropping(true)}>
              {t('writingDiscard')}
            </Button>
          </ActionBar>
          {dropping && (
            <Modal
              size="compact"
              showCancel
              title={t('writingDiscard')}
              t={t}
              onClose={() => setDropping(false)}
              footer={
                <Button
                  tone="danger"
                  onClick={() => {
                    setDropping(false);
                    writing?.review(key, entry, 'dismiss');
                  }}
                >
                  {t('writingDiscard')}
                </Button>
              }
            >
              <p>{t('reviewDrop')}</p>
            </Modal>
          )}
        </div>
      )}
      {entry?.phase === 'stopped' && (
        <p role="status" className={css.documentNote}>
          {t('stoppedWriting')}
        </p>
      )}
      {(error || entry?.phase === 'failed') && (
        <p role="alert" className={css.editorFeedback}>
          {entry?.phase === 'failed' ? writingFailure(entry.error, t) : error}
        </p>
      )}
      <div className={css.composer}>
        <Icon kind="writing" size={18} />
        <TextArea
          ref={notes}
          rows={1}
          readOnly={running}
          onKeyDown={(event) => {
            if (
              event.ctrlKey &&
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              state.text.trim()
            ) {
              event.preventDefault();
              submit();
            }
          }}
          className={css.instruction}
          aria-label={t('writingInstruction')}
          placeholder={t('writingHint')}
          value={instruction}
          maxLength={MAX_WRITING_INSTRUCTION_CHARS}
          disabled={!writing || state.busy || entry?.phase === 'review'}
          onChange={(e) => writing?.edit(key, e.target.value)}
        />
        {running ? (
          <AgentRunStatus
            embedded
            compact
            t={t}
            labels={writingProgressLabels(t)}
            stop={() => writing?.stop(key)}
            run={entry.run}
          />
        ) : (
          <Button
            tooltip={!state.text.trim() ? t('writingNeedsText') : undefined}
            variant="primary"
            disabled={!writing || state.busy || entry?.phase === 'review' || !state.text.trim()}
            onClick={submit}
          >
            {t('optimize')}
          </Button>
        )}
      </div>
      {!running && !state.text.trim() && (
        <small className={css.documentNote}>{t('writingNeedsText')}</small>
      )}
    </>
  );
}
