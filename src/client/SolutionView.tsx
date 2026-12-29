import { designFor } from '../shared/documentNames';
import { useRunningDocuments } from './documentActivity';
import { DeliveryContext } from './deliveryContext';
import { WORKTREE } from '../shared/solution';
import { SolutionReview } from './SolutionReview';
import * as React from 'react';
import { parseJob } from '../shared/agentJobs';
import { parseSolutionPage, type SolutionPage, type SolutionTarget } from '../shared/solution';
import { request } from './api';
import { type DocumentDrafts } from './drafts';
import { Button } from './Controls';
import { errorText, isRuleBlock } from './errors';
import { AppError } from '../shared/errors';
import type { Translate } from './locale';
import { Modal } from './Modal';
import { MarkdownReader } from './DocumentPreview';
import type { ReadStoredImage } from './markdownImages';
import { useReaderPreference } from './readerPreference';
import { ReadStateGuide } from './ReadStateGuide';
import { useRuleSchedule } from './ruleRuns';
import { SolutionContext, usePlanningDirty, taskStatus, type Edits } from './solutionTasks';
import { StateGuide } from './StateGuide';
import css from './solution.module.css';

interface Props {
  target: SolutionTarget;
  workspace: string;
  send?: typeof request;
  positions?: Map<string, number>;
  readImage: ReadStoredImage;
  drafts: DocumentDrafts;
  t: Translate;
  onSaved: () => void;
  onBack: () => void;
  onRules?: () => void;
  onSettings?: () => void;
  onPlan?: () => void;
  onWrite?: () => void;
}

export function SolutionView({
  target,
  workspace,
  send = request,
  positions,
  readImage,
  drafts,
  t,
  onSaved,
  onBack,
  onRules,
  onSettings,
  onWrite,
  onPlan,
}: Props) {
  const scope = React.useContext(SolutionContext);
  const schedule = useRuleSchedule();
  const delivery = React.useContext(DeliveryContext);
  const { workspaceId, directory, path, expectedProjectPath } = target;
  const [page, show] = React.useState<SolutionPage>();
  const [revision, bump] = React.useReducer((v: number) => v + 1, 0);
  const [failure, fail] = React.useState<string | AppError>('');
  const error = typeof failure === 'string' ? failure : errorText(failure, t);
  const [dialog, open] = React.useState<'discard' | 'save'>();
  const [parse, setParse] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [wide, toggleWidth] = useReaderPreference('wide');
  const [previous, compare] = React.useState(false);

  const [draft, update] = React.useState<Edits>();
  const action = React.useRef<AbortController>(undefined);
  const job = page?.job;
  const item = job ? scope?.items.get(job.id) : undefined;
  const track = scope?.track,
    edits = scope?.edits,
    forget = scope?.forget;
  const candidate = page?.candidate;
  const active = job && !job.terminal;
  const dirty = usePlanningDirty(drafts, workspace, target);
  const designPath = designFor(path);
  const key = JSON.stringify([workspaceId, workspace, expectedProjectPath, directory, designPath]);
  const pendingDraft = drafts.get(key);
  const running = useRunningDocuments();
  const optimizing = running(key);
  const write = onWrite && (
    <Button
      size={page?.design || candidate ? 'sm' : 'md'}
      variant="outline"
      disabled={busy || !!delivery?.page?.state.writer}
      onClick={onWrite}
    >
      {t(
        pendingDraft
          ? 'solutionContinue'
          : page && !page.baseline.exists
            ? 'solutionManual'
            : 'solutionWrite',
      )}
    </Button>
  );
  React.useEffect(() => () => action.current?.abort(), []);
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fail('');
    void send(
      {
        operation: 'solution',
        action: 'inspect',
        workspaceId,
        directory,
        path,
        expectedProjectPath,
      },
      signal,
    )
      .then((v) => {
        if (signal.aborted) return;
        const next = parseSolutionPage(v);
        const { candidate: c, job: j } = next;
        if (j) {
          if (!j.terminal || c)
            track?.({
              job: j,
              target: { workspaceId, directory, path, expectedProjectPath },
              workspace,
            });
          else forget?.(j.id);
        }
        update(
          c && j
            ? (edits?.get(j.id) ?? {
                text: c.sections.map((s) => '## ' + s.title + '\n\n' + s.body).join('\n\n'),
                answers: c.questions.map(() => ''),
                mode: 'preview',
              })
            : undefined,
        );
        show(next);
      })
      .catch((e) => {
        if (!signal.aborted) fail(e instanceof AppError ? e : errorText(e, t));
      });
    return () => controller.abort();
  }, [
    revision,
    send,
    workspace,
    workspaceId,
    directory,
    path,
    expectedProjectPath,
    t,
    track,
    edits,
    forget,
  ]);
  React.useEffect(() => {
    if (active && item?.job.terminal) bump();
  }, [active, item?.job.terminal]);
  function refresh() {
    bump();
  }
  function afterCommit() {
    open(undefined);
    compare(false);
    show(undefined);
    bump();
  }
  function execute(run: (signal: AbortSignal) => Promise<void>) {
    if (busy) return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true);
    fail('');
    void run(controller.signal)
      .catch((e) => {
        if (!controller.signal.aborted) fail(e instanceof AppError ? e : errorText(e, t));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
  }
  const needsRules = failure instanceof AppError && isRuleBlock(failure.code) && onRules;
  if (!page)
    return error ? (
      <StateGuide kind="error" title={t('readFailed')} message={error}>
        {write}
        <Button variant="outline" onClick={refresh}>
          {t('refresh')}
        </Button>
        <Button variant="ghost" onClick={needsRules || onBack}>
          {t(needsRules ? 'next_rules' : 'ruleReturn')}
        </Button>
      </StateGuide>
    ) : (
      <ReadStateGuide t={t} />
    );
  const { baseline, design, backend, requirement, available } = page;
  function generationBlock() {
    const writer = delivery?.page?.state.writer;
    if (writer) return t('writerActive', { id: writer });
    if (optimizing) return t('writingLocked');
    if (!baseline.matched) return t('solutionBranch');
    if (dirty) return t('solutionUnsaved');
    if (!requirement.trim()) return t('ruleMissingInput');
    if (!available) return t('solutionUnavailable');
    return baseline.roots.length ? '' : t('SOLUTION_NO_SOURCE');
  }
  const locked = generationBlock();
  const recovery = needsRules ? (
    <Button size="sm" onClick={onRules}>
      {t('next_rules')}
    </Button>
  ) : !available && baseline.matched && !dirty && onSettings ? (
    <Button size="sm" onClick={onSettings}>
      {t('settings')}
    </Button>
  ) : null;
  const stale = candidate && (candidate.version !== baseline.version || !baseline.matched);
  function start() {
    if (locked) {
      fail(locked);
      return;
    }
    execute(async (signal) => {
      const next = parseJob(
        await send(
          {
            ...target,
            operation: 'solution',
            action: 'generate',
            version: baseline.version,
            roots: [WORKTREE],
            key: crypto.getRandomValues(new Uint32Array(4)).join('-'),
            backend,
            approved: true,
          },
          signal,
        ),
      );
      if (signal.aborted) return;
      if (job && job.id !== next.id) forget?.(job.id);
      track?.({ job: next, target, workspace });
      afterCommit();
    });
  }
  function finish(adopt: boolean) {
    if (!job || !draft) return;
    execute(async (signal) => {
      const result = await send(
        adopt
          ? {
              ...target,
              operation: 'solution',
              action: 'adopt',
              id: job.id,
              document: draft.text,
              answers: draft.answers,
            }
          : { ...target, operation: 'solution', action: 'discard', id: job.id },
        signal,
      );
      if (signal.aborted) return;
      if (!result || typeof result !== 'object' || !('saved' in result) || result.saved !== adopt)
        throw Error();
      forget?.(job.id);
      delivery?.reload();
      if (adopt) {
        onSaved();
        schedule(target, parse);
      }
      afterCommit();
    });
  }
  const subject = path.replace(/-?需求文档\.md$/, '') || directory;
  const run = job && job.terminal && job.status !== 'succeeded' ? taskStatus(job, t) : '';
  const generate = (
    <Button
      size={design || candidate ? 'sm' : 'md'}
      variant={design || candidate ? 'outline' : 'primary'}
      disabled={busy || !!locked || delivery?.page?.state.paused}
      onClick={start}
    >
      {t(design || candidate ? 'solutionRedo' : 'solutionGenerate')}
    </Button>
  );
  const invalid =
    !!stale ||
    optimizing ||
    dirty ||
    !draft?.text.trim() ||
    !!draft?.answers.some((v) => !v.trim());
  const dismiss = () => {
    open(undefined);
    fail('');
  };
  const modal = dialog ? (
    <Modal
      showCancel
      size={dialog === 'discard' || baseline.exists ? 'compact' : 'default'}
      title={t(dialog === 'discard' ? 'solutionDiscard' : 'solutionAdopt')}
      busy={busy}
      t={t}
      onClose={dismiss}
      footer={
        <Button
          variant={dialog === 'discard' || baseline.exists ? 'outline' : 'primary'}
          tone={dialog === 'discard' || baseline.exists ? 'danger' : 'neutral'}
          disabled={busy || (dialog !== 'discard' && invalid)}
          onClick={() => finish(dialog !== 'discard')}
        >
          {t(dialog === 'discard' ? 'solutionDiscard' : parse ? 'saveAndParse' : 'save')}
        </Button>
      }
    >
      <p>
        {t(
          dialog === 'discard'
            ? 'solutionKeep'
            : baseline.exists
              ? 'solutionReplace'
              : 'solutionCreate',
        )}
      </p>
      <code>{[expectedProjectPath, directory, designPath].join('/')}</code>
      {error && <p role="alert">{error}</p>}
    </Modal>
  ) : null;
  if (active)
    return (
      <StateGuide
        kind={error ? 'error' : 'loading'}
        title={taskStatus(item?.job ?? job, t)}
        subject={subject}
        message={error || item?.error || t('solutionBackground')}
      >
        <Button variant="ghost" onClick={onBack}>
          {t('ruleReturn')}
        </Button>
        <Button variant="ghost" onClick={refresh}>
          {t('refresh')}
        </Button>
        {item && (
          <Button
            tone="warning"
            disabled={item.job.status === 'cancelling'}
            onClick={() => scope?.stop(item)}
          >
            {t('solutionStop')}
          </Button>
        )}
      </StateGuide>
    );
  if (!candidate && !design)
    return (
      <>
        <StateGuide
          kind={error || run || (locked && !pendingDraft) ? 'error' : 'search'}
          title={run || t(pendingDraft ? 'solutionDraft' : 'solutionEmpty')}
          subject={subject}
          message={error || locked || t('solutionIntro')}
        >
          {write}
          {generate}
          {recovery ?? (
            <Button variant="ghost" onClick={locked ? refresh : onBack}>
              {t(locked ? 'refresh' : 'rulesDoc')}
            </Button>
          )}
        </StateGuide>
        {modal}
      </>
    );
  function change(next: Edits) {
    if (job) edits?.set(job.id, next);
    update(next);
  }
  const reviewing = candidate && draft && !previous;
  const warning = stale ? t('SOLUTION_STALE') : error || locked || run;
  return (
    <div className={css.page}>
      {!reviewing && (
        <header className={css.head}>
          <div>
            <strong>{subject}</strong>
            <div className={css.meta}>
              {t('solutionSaved')} · {baseline.head.slice(0, 10)} · {baseline.branch}
            </div>
          </div>
          <div className={css.tools}>
            <Button size="sm" variant="ghost" onClick={toggleWidth}>
              {t(wide ? 'deskReading' : 'deskFullWidth')}
            </Button>
            {candidate ? (
              <Button size="sm" onClick={() => compare(false)}>
                {t('solutionReturn')}
              </Button>
            ) : (
              <>
                {onPlan && (
                  <Button size="sm" onClick={onPlan}>
                    {t('planGo')}
                  </Button>
                )}
                {write}
                {generate}
              </>
            )}
          </div>
        </header>
      )}
      {warning && (
        <div className={css.warning} role={stale || error ? 'alert' : 'status'}>
          {warning}
          {!stale && recovery
            ? recovery
            : (stale || locked || error) && (
                <Button variant="ghost" size="sm" onClick={refresh}>
                  {t('refresh')}
                </Button>
              )}
        </div>
      )}
      {reviewing && candidate && draft ? (
        <SolutionReview
          key={candidate.reference}
          candidate={candidate}
          draft={draft}
          change={change}
          target={target}
          jobId={job?.id}
          requirement={requirement}
          stale={!!stale}
          send={send}
          wide={wide}
          toggleWidth={toggleWidth}
          positions={positions}
          path={designPath}
          readImage={readImage}
          t={t}
          busy={busy}
          blocked={!!stale || optimizing || dirty || !job}
          onCompare={design ? () => compare(true) : undefined}
          onDiscard={() => open('discard')}
          onAdopt={(value) => {
            setParse(value);
            open('save');
          }}
          resume={pendingDraft && write}
        />
      ) : (
        <MarkdownReader
          leftOutline
          key={baseline.version}
          path={designPath}
          text={design ?? ''}
          wide={wide}
          positions={positions}
          readImage={readImage}
          t={t}
        />
      )}
      {modal}
    </div>
  );
}
