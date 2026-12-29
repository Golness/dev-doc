import * as React from 'react';
import { SOLUTION_BYTES, type SolutionArtifact, type SolutionTarget } from '../shared/solution';
import { ActionBar } from './ActionBar';
import type { request } from './api';
import { Button, DisclosureSummary, DisclosureTrigger, TextArea } from './Controls';
import { DocumentPreview } from './DocumentPreview';
import files from './files.module.css';
import type { Translate } from './locale';
import { clipboardImages, readStoredImage, type ReadStoredImage } from './markdownImages';
import { Modal } from './Modal';
import { RuleActionButton } from './RuleActionButton';
import { SolutionEvidence } from './SolutionEvidence';
import { SolutionRule } from './SolutionRule';
import type { Edits } from './solutionTasks';
import css from './solution.module.css';

interface Props {
  candidate: SolutionArtifact;
  draft: Edits;
  change: (draft: Edits) => void;
  target: SolutionTarget;
  jobId?: string;
  requirement: string;
  stale: boolean;
  send: typeof request;
  wide: boolean;
  toggleWidth: () => void;
  positions?: Map<string, number>;
  path: string;
  readImage: ReadStoredImage;
  t: Translate;
  busy: boolean;
  blocked: boolean;
  onCompare?: () => void;
  onDiscard: () => void;
  onAdopt: (parse: boolean) => void;
  resume: React.ReactNode;
}

function GenerationDetails({ candidate, target, jobId, requirement, stale, send, t }: Props) {
  const lines = requirement.split('\n');
  return (
    <>
      <p className={css.info}>
        {candidate.head.slice(0, 10)} · {candidate.backend}
        {candidate.tokens != null &&
          ' · ' + t('solutionTokens', { count: candidate.tokens.toLocaleString() })}
      </p>
      {candidate.sections.map((section, i) => (
        <section className={css.basis} key={i}>
          <strong>{section.title}</strong>
          <details>
            <DisclosureSummary>
              {t('solutionLines')} · {section.lines.map((n) => 'L' + n).join(' / ')}
            </DisclosureSummary>
            {stale ? (
              <p>{t('SOLUTION_STALE')}</p>
            ) : (
              section.lines.map((n) => (
                <p key={n}>
                  {n}　{lines[n - 1]}
                </p>
              ))
            )}
          </details>
          <details>
            <DisclosureSummary>
              {t('solutionSources')} · {section.sources.length}
            </DisclosureSummary>
            {jobId &&
              section.sources.map((n) => (
                <SolutionEvidence
                  key={n}
                  target={target}
                  jobId={jobId}
                  source={candidate.evidence[n - 1]}
                  number={n}
                  send={send}
                  t={t}
                />
              ))}
          </details>
        </section>
      ))}
    </>
  );
}

/** A review is scoped to a generation job. Only adoption writes the paired design file. */
export function SolutionReview(props: Props) {
  const {
    candidate,
    draft,
    change,
    path,
    positions,
    wide,
    toggleWidth,
    readImage,
    t,
    busy,
    blocked,
    onCompare,
    onDiscard,
    onAdopt,
    resume,
  } = props;
  const [dialog, show] = React.useState<'questions' | 'basis' | { code: string }>();
  const [pasteError, setPasteError] = React.useState(false);
  const rulesId = React.useId();
  const [rulesOpen, setRulesOpen] = React.useState(true);
  const [scope] = React.useState(() => Symbol());
  const [localPositions] = React.useState(() => new Map<string, number>());
  const read = React.useRef<(() => string) | null>(null);
  const live = React.useRef(draft);
  live.current = draft;
  const firstMissing = draft.answers.findIndex((answer) => !answer.trim());
  const missing = draft.answers.filter((answer) => !answer.trim()).length;
  const rich = draft.mode === 'preview';
  const bodyError = !draft.text.trim()
    ? t('solutionEmptyBody')
    : new TextEncoder().encode(draft.text).length > SOLUTION_BYTES
      ? t('BUDGET_EXCEEDED')
      : '';
  function update(patch: Partial<Edits>) {
    const next = { ...live.current, ...patch };
    live.current = next;
    change(next);
  }
  function flush(mode = live.current.mode) {
    const text = read.current?.() ?? live.current.text;
    update({ mode, text });
    return text;
  }
  function adopt(parse: boolean) {
    const text = flush();
    if (busy || blocked || !text.trim() || new TextEncoder().encode(text).length > SOLUTION_BYTES)
      return;
    if (missing) show('questions');
    else onAdopt(parse);
  }
  const close = () => show(undefined);
  return (
    <>
      <header className={css.reviewHead}>
        <strong data-devdoc-tip={path}>{path}</strong>
        <div className={css.tools}>
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={rich}
            disabled={busy}
            onClick={() => flush('preview')}
          >
            {t('deskRich')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={!rich}
            disabled={busy}
            onClick={() => flush('edit')}
          >
            {t('deskCode')}
          </Button>
          {rich && (
            <Button size="sm" variant="ghost" onClick={toggleWidth}>
              {t(wide ? 'deskReading' : 'deskFullWidth')}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-haspopup="dialog"
            onClick={() => {
              flush();
              show('basis');
            }}
          >
            {t('solutionBasis')}
          </Button>
          {onCompare && (
            <Button
              size="sm"
              onClick={() => {
                flush();
                onCompare();
              }}
            >
              {t('solutionOld')}
            </Button>
          )}
          {resume}
        </div>
      </header>
      <div className={files.container}>
        <div className={files.document}>
          <DocumentPreview
            leftOutline
            outlineFooter={
              candidate.codes.length > 0 && (
                <section className={css.references} aria-label={t('solutionReferences')}>
                  <DisclosureTrigger
                    expanded={rulesOpen}
                    controls={rulesId}
                    onClick={() => setRulesOpen(!rulesOpen)}
                  >
                    {t('solutionReferences')}
                    <span className={css.count}>{candidate.codes.length}</span>
                  </DisclosureTrigger>
                  <div id={rulesId} hidden={!rulesOpen}>
                    {candidate.codes.map((code) => (
                      <Button
                        key={code}
                        shape="compact"
                        variant="ghost"
                        tone="business"
                        aria-haspopup="dialog"
                        onClick={() => {
                          flush();
                          show({ code });
                        }}
                      >
                        <span>{code}</span>
                      </Button>
                    ))}
                  </div>
                </section>
              )
            }
            path={candidate.reference + '/' + path}
            positions={positions ?? localPositions}
            t={t}
            wide={wide}
            mode={draft.mode}
            saved=""
            draft={draft.text}
            busy={busy}
            imageBusy={false}
            images={{
              scope,
              read: (source, signal) => readStoredImage(readImage, source, signal),
              // Adoption accepts Markdown only. Never insert temporary attachment URLs.
              store: async () => {
                throw Error(t('solutionPaste'));
              },
              onBusy: () => setPasteError(false),
              onError: () => setPasteError(true),
            }}
            readMarkdown={read}
            reload={0}
            onChange={(text) => {
              setPasteError(false);
              update({ text });
            }}
            onSave={() => adopt(true)}
            onPaste={(event) => {
              if (event.clipboardData && clipboardImages(event.clipboardData).length) {
                event.preventDefault();
                setPasteError(true);
              }
            }}
            error={bodyError || (pasteError ? t('solutionPaste') : '')}
          />
        </div>
      </div>
      <ActionBar
        placement="page"
        leading={<span className={css.info}>{t('solutionSession')}</span>}
      >
        {candidate.questions.length > 0 && (
          <Button
            size="sm"
            variant={missing ? 'primary' : 'ghost'}
            disabled={busy}
            aria-haspopup="dialog"
            onClick={() => {
              flush();
              show('questions');
            }}
          >
            {t(missing ? 'solutionDecide' : 'solutionDecided', {
              count: missing || draft.answers.length,
            })}
          </Button>
        )}
        {!missing && (
          <RuleActionButton
            kind="adopt"
            t={t}
            disabled={busy || blocked || !!bodyError}
            onAction={adopt}
          />
        )}
        <Button
          size="sm"
          variant="ghost"
          tone="danger"
          disabled={busy}
          onClick={() => {
            flush();
            onDiscard();
          }}
        >
          {t('solutionDiscard')}
        </Button>
      </ActionBar>
      {typeof dialog === 'object' && (
        <Modal t={t} size="large" title={dialog.code} onClose={close}>
          <SolutionRule code={dialog.code} target={props.target} send={props.send} t={t} />
        </Modal>
      )}
      {dialog === 'basis' && (
        <Modal t={t} size="wide" title={t('solutionBasis')} onClose={close}>
          <GenerationDetails {...props} />
        </Modal>
      )}
      {dialog === 'questions' && (
        <Modal
          t={t}
          title={
            t('solutionQuestions') +
            ' · ' +
            (draft.answers.length - missing) +
            '/' +
            draft.answers.length
          }
          onClose={close}
          footer={
            <Button variant="primary" onClick={close}>
              {t('solutionReturn')}
            </Button>
          }
        >
          <div className={css.questions}>
            <p className={css.info}>{t('solutionResolve')}</p>
            {candidate.questions.map((q, n) => (
              <label key={n}>
                {q}
                <TextArea
                  data-initial-focus={n === Math.max(0, firstMissing) || undefined}
                  value={draft.answers[n]}
                  onChange={(e) =>
                    update({
                      answers: draft.answers.map((v, i) => (i === n ? e.target.value : v)),
                    })
                  }
                />
              </label>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
