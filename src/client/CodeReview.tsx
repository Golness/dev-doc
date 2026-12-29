import { useNavigationLock } from './NavigationLockContext';
import * as React from 'react';
import { Skeleton } from './StateGuide';
import { Button, Checkbox, DisclosureSummary, TextArea } from './Controls';
import { Icon } from './Icon';
import { Select } from './Select';
import { StageSurface } from './StageSurface';
import { TextDiff } from './TextDiff';
import { compareText } from './textReview';
import { taskNo } from './TaskReview';
import { SolutionContext, reviewStatus } from './solutionTasks';
import { errorText } from './errors';
import type { Translate } from './locale';
import type { request } from './api';
import type { TaskPlan } from '../shared/taskPlan';
import type { SolutionTarget } from '../shared/solution';
import { parseJob } from '../shared/agentJobs';
import {
  isOpen,
  parseReview,
  parseReviewPreview,
  REVIEW_LIMIT,
  roleNames,
  type ReviewRequest,
  type ReviewState,
  type Anchor,
  type Level,
  type Decision,
} from '../shared/codeReview';
import type { CodingState } from '../shared/coding';
import css from './codeReview.module.css';

type Props = {
  target: SolutionTarget;
  workspace: string;
  send: typeof request;
  plan: TaskPlan;
  source: CodingState;
  t: Translate;
  blocked: boolean;
  onClose: () => void;
};
type Source = ReviewState['data']['page']['files'][number];
type Preview = ReturnType<typeof parseReviewPreview> & { issue: number };
type Selection = { path: string; line: number; side: Anchor['side'] };
const levels: Level[] = ['block', 'question', 'suggestion'];
const label = (v: string) => 'cr' + v.charAt(0).toUpperCase() + v.slice(1);

function linesOf(text: string) {
  return text ? text.replace(/\n$/, '').split('\n') : [];
}
function changed(file: Source) {
  let before = 1,
    after = 1;
  const rows: { side: Anchor['side']; line: number; text: string }[] = [];
  for (const p of compareText(file.before ?? '', file.after).parts) {
    if ('text' in p) {
      const n = linesOf(p.text).length;
      before += n;
      after += n;
    } else {
      for (const text of linesOf(p.before)) rows.push({ side: 'before', line: before++, text });
      for (const text of linesOf(p.after)) rows.push({ side: 'after', line: after++, text });
    }
  }
  return rows;
}

function Changes({
  file,
  selected,
  onPick,
  t,
}: {
  file: Source;
  selected?: Selection;
  onPick: (s: Selection) => void;
  t: Translate;
}) {
  const rows = React.useMemo(() => changed(file), [file]);
  const focus = rows.findIndex((r) => r.line === selected?.line && r.side === selected.side);
  const [page, set] = React.useState(0);
  React.useEffect(() => {
    set(focus >= 0 ? Math.floor(focus / 60) : 0);
  }, [focus]);
  const active = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    active.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [page, focus]);
  const count = rows.filter((x) => x.side === 'after').length;
  return (
    <>
      <div className={css.bar}>
        <strong>
          {t('crLines')}　+{count}　−{rows.length - count}
        </strong>
        {rows.length > 60 && (
          <>
            <Button size="sm" disabled={!page} onClick={() => set(page - 1)}>
              <Icon kind="chevronLeft" /> {t('reviewPrevious')}
            </Button>
            <small>
              {page + 1} / {Math.ceil(rows.length / 60)}
            </small>
            <Button
              size="sm"
              disabled={(page + 1) * 60 >= rows.length}
              onClick={() => set(page + 1)}
            >
              {t('reviewNext')} <Icon kind="chevronRight" />
            </Button>
          </>
        )}
      </div>
      <div className={css.code} ref={active}>
        {rows.slice(page * 60, page * 60 + 60).map(({ line, side, text }, i) => (
          <Button
            key={side + line}
            variant="ghost"
            shape="row"
            data-side={side}
            aria-pressed={page * 60 + i === focus}
            onClick={() => onPick({ path: file.path, line, side })}
          >
            <span>
              {side === 'after' ? '+' : '−'} {line}
            </span>
            <code>{text}</code>
          </Button>
        ))}
      </div>
    </>
  );
}

export function CodeReview({ target, workspace, send, plan, source, t, blocked, onClose }: Props) {
  const run = source.job.id;
  const lock = useNavigationLock();
  const scope = React.useContext(SolutionContext),
    track = scope?.track;
  const [state, setState] = React.useState<ReviewState>();
  const [error, fail] = React.useState(''),
    [busy, pending] = React.useState(false);
  const [preview, offer] = React.useState<Preview>();
  const [approved, allow] = React.useState(false);
  const [writing, write] = React.useState(false);
  const [selected, pick] = React.useState<Selection>();
  const [filePath, fileChoice] = React.useState('');
  const [task, assign] = React.useState(source.data.order[0]),
    [level, rate] = React.useState<Level>('question');
  const [message, edit] = React.useState('');
  const [issue, discuss] = React.useState(0);
  const [full, expand] = React.useState(false);
  const [reload, refresh] = React.useReducer((n: number) => n + 1, 0);
  const requestRef = React.useRef<AbortController>(undefined);
  const uid = React.useId();
  const data = state?.data,
    page = data?.page;
  const item = state?.job && scope?.items.get(state.job.id);
  const job = item?.job ?? state?.job;
  const readOnly = blocked || !data || data.latest !== data.version;
  const live = !!job && !job.terminal;
  const disabled = busy || readOnly || live;
  const file = page?.files.find((f) => f.path === filePath) ?? page?.files[0];
  const names = new Map(plan.tasks.map((t, i) => [t.id, taskNo(i) + '　' + t.title]));
  const latest = () => refresh();
  const selectFile = (path: string) => {
    write(false);
    fileChoice(path);
    pick(undefined);
    discuss(0);
    edit('');
  };
  const choose = (s: Selection) => {
    write(true);
    pick(s);
    discuss(0);
    edit('');
    const first = source.data.steps.find((v) => v.paths.includes(s.path));
    if (first) assign(first.task);
  };
  const locate = (a: Anchor) => {
    write(false);
    fileChoice(a.path);
    pick({ side: a.side, line: a.line, path: a.path });
    assign(a.task);
  };
  const notes = scope?.notes;
  React.useEffect(() => {
    if (!notes || !data) return;
    const key = JSON.stringify([run, data.stamp]);
    if (message) notes.set(key, { writing, selected, filePath, task, level, message, issue });
    else notes.delete(key);
  }, [notes, run, data, writing, selected, filePath, task, level, message, issue]);

  const reset = (v: ReviewState, focus?: Selection) => {
    setState(v);
    write(false);
    edit('');
    discuss(0);
    pick(undefined);
    offer(undefined);
    allow(false);
    const first = v.data.page.threads.find(
      (th) => isOpen(th) && th.finding.level === 'block' && th.origin === v.data.version,
    );
    if (focus) {
      fileChoice(focus.path);
      pick(focus);
    } else if (first) locate(first.finding.anchor);
    const saved = notes?.get(JSON.stringify([run, v.data.stamp]));
    if (saved && !focus) {
      write(saved.writing);
      pick(saved.selected);
      fileChoice(saved.filePath);
      assign(saved.task);
      rate(saved.level);
      edit(saved.message);
      discuss(saved.issue);
    }
    if (v.job && !v.job.terminal)
      track?.({ job: v.job, workspace, target, review: v.data.issue ? 'repair' : 'review' });
  };
  const call = async (request: ReviewRequest, focus?: Selection) => {
    if (requestRef.current) return;
    const controller = new AbortController(),
      { signal } = controller;
    requestRef.current = controller;
    if (request.action === 'decide' || request.action === 'note')
      lock({
        workspace: { id: target.workspaceId, title: workspace },
        feature: t('promptReview'),
        resource: { kind: 'file', path: target.path },
        state: 'saving',
      });
    pending(true);
    fail('');
    const sendRequest = (request: ReviewRequest) =>
      send({ ...target, operation: 'coding', action: 'review', request }, signal);
    try {
      let result = await sendRequest(request);
      if (signal.aborted) return;
      if (request.action === 'preview') {
        const info = parseReviewPreview(result);
        if (request.issue) {
          offer({ ...info, issue: request.issue });
          allow(false);
          return;
        }
        // A read-only review consumes its scoped ticket immediately. Repairs still require approval.
        result = await sendRequest({
          action: 'start',
          run,
          stamp: request.stamp,
          issue: 0,
          ticket: info.ticket,
          key: crypto.randomUUID(),
          approved: true,
        });
        if (signal.aborted) return;
      }
      if (request.action === 'start' || request.action === 'preview') {
        const next = parseJob(result);
        track?.({ job: next, workspace, target, review: request.issue ? 'repair' : 'review' });
        offer(undefined);
        const fresh = parseReview(await sendRequest({ action: 'view', run, version: 0 }));
        if (!signal.aborted) reset(fresh);
      } else reset(parseReview(result), focus);
    } catch (e) {
      if (!signal.aborted) {
        offer(undefined);
        fail(errorText(e, t));
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = undefined;
        lock(null);
        pending(false);
      }
    }
  };
  React.useEffect(() => {
    void call({ action: 'view', run, version: 0 });
    return () => {
      requestRef.current?.abort();
      requestRef.current = undefined;
    };
  }, [run, reload]);
  React.useEffect(() => {
    if (!busy && !error && job?.terminal && !state?.job?.terminal) refresh();
  }, [job?.terminal, busy, state?.job?.terminal]);
  const view = (version: number, focus?: Selection) =>
    void call({ action: 'view', run, version }, focus);
  const prepare = (issue: number) =>
    data && void call({ action: 'preview', run, stamp: data.stamp, issue });
  const decide = (decision: Decision) =>
    data &&
    void call({ action: 'decide', run, stamp: data.stamp, issue, decision, text: message.trim() });
  const open = page?.threads.filter(isOpen) ?? [];
  const remaining = !!data && data.rounds < REVIEW_LIMIT;
  const complete =
    live && !data?.issue && job ? REVIEW_LIMIT - job.total + job.accepted : (data?.rounds ?? 0);
  const sorted = page?.threads
    .map((thread, i) => ({ thread, n: i + 1 }))
    .sort(
      (a, b) =>
        Number(isOpen(b.thread)) - Number(isOpen(a.thread)) ||
        levels.indexOf(a.thread.finding.level) - levels.indexOf(b.thread.finding.level),
    );
  const editor = (
    <TextArea
      rows={3}
      value={message}
      disabled={disabled}
      aria-label={t('crMessage')}
      placeholder={t('crMessage')}
      onChange={(e) => edit(e.target.value)}
    />
  );
  if (full && file)
    return (
      <TextDiff
        t={t}
        comparison={compareText(file.before ?? '', file.after)}
        fileName={file.path}
        beforeLabel={t('codingOriginal')}
        afterLabel={'C' + data?.version}
        onBack={() => expand(false)}
      />
    );
  return (
    <StageSurface
      confirm={!!preview}
      t={t}
      title={preview?.issue ? t('crRepairName') : t('promptReview')}
      size={preview ? 'default' : 'wide'}
      busy={busy}
      onClose={preview ? () => offer(undefined) : onClose}
      footer={
        <>
          <Button disabled={busy} onClick={preview ? () => offer(undefined) : onClose}>
            {t(preview ? 'back' : 'codingView')}
          </Button>
          {preview && data ? (
            <Button
              variant="primary"
              disabled={disabled || !approved}
              onClick={() =>
                void call({
                  action: 'start',
                  run,
                  stamp: data.stamp,
                  issue: preview.issue,
                  ticket: preview.ticket,
                  key: crypto.randomUUID(),
                  approved: true,
                })
              }
            >
              {t('crApprove')}
            </Button>
          ) : (
            <>
              <Button disabled={busy} onClick={latest}>
                {t('refresh')}
              </Button>
              {live && item ? (
                <Button
                  tone="warning"
                  disabled={job?.status === 'cancelling'}
                  onClick={() => scope?.stop(item)}
                >
                  {t('crStop')}
                </Button>
              ) : (
                data &&
                !readOnly &&
                remaining && (
                  <Button
                    variant="primary"
                    disabled={disabled}
                    tooltip={t('crLimit')}
                    onClick={() => prepare(0)}
                  >
                    {t(data.version === 1 ? 'crStart' : 'crAgain')}
                  </Button>
                )
              )}
            </>
          )}
        </>
      }
    >
      <div className={css.stack}>
        <div className={css.bar}>
          <strong>{target.directory}</strong>
          {data && (
            <>
              <span>C{data.version}</span>
              <small>
                {t('crCount')} {complete} / {REVIEW_LIMIT}{' '}
                {live && !data.issue && complete < REVIEW_LIMIT && t(roleNames[complete])}
              </small>
            </>
          )}
        </div>
        {(error || item?.error) && <p role="alert">{error || item?.error}</p>}
        {!state && busy && <Skeleton layout="list" label={t('loading')} />}
        {data &&
          page &&
          file &&
          (preview ? (
            <>
              <strong>
                {t('solutionBackend')} · {preview.backend} {preview.skill && ' · ' + preview.skill}
              </strong>
              <span>
                {t('codingRead')} · {t('projectSources')}
              </span>
              <strong>
                #{preview.issue}　{page.threads[preview.issue - 1].finding.message}
              </strong>
              <span>{t('crRepairHint')}</span>
              <small>
                {t('crRepairPaths')} · {Object.keys(source.data.spec.files).join(' · ')}
              </small>
              <label className={css.grant}>
                <Checkbox
                  checked={approved}
                  disabled={busy}
                  onChange={(e) => allow(e.target.checked)}
                />
                {t('crRead')}
              </label>
            </>
          ) : (
            <>
              {data.latest > 1 && (
                <div className={css.bar}>
                  {Array.from({ length: data.latest }, (_, i) => (
                    <Button
                      size="sm"
                      key={i}
                      aria-pressed={data.version === i + 1}
                      disabled={busy}
                      onClick={() => view(i + 1)}
                    >
                      C{i + 1}
                    </Button>
                  ))}
                </div>
              )}
              {readOnly && <p role="alert">{t(blocked ? 'codingExpired' : 'crOlder')}</p>}
              {!job && !page.report && <strong role="status">{t('crNeedsReview')}</strong>}
              {job && <strong role="status">{reviewStatus(job, t, !!data.issue)}</strong>}
              {!remaining && !live && <strong role="status">{t('crBudget')}</strong>}
              {data.rounds === REVIEW_LIMIT && (
                <p>
                  {t('ruleConfirmed')} ·{' '}
                  {data.coverage.total -
                    data.coverage.excluded.length -
                    data.coverage.blocked.length}{' '}
                  / {data.coverage.total}
                </p>
              )}
              {page.groups.some((g) => g.proof.kind === 'test') && (
                <p role="alert">
                  {t('ruleUntested')} ·{' '}
                  {[
                    ...new Set(
                      page.groups.flatMap((g) => (g.proof.kind === 'test' ? g.proof.codes : [])),
                    ),
                  ].join(' · ')}
                </p>
              )}
              {!!data.coverage.blocked.length && (
                <p role="alert">
                  {t('ruleBlocked')} · {data.coverage.blocked.join(' · ')}
                </p>
              )}
              {!!data.coverage.excluded.length && (
                <p>
                  {t('ruleExcluded')} · {data.coverage.excluded.join(' · ')}
                </p>
              )}
              <details>
                <DisclosureSummary>
                  {t('ruleProofs')} · {page.groups.length}　{t('planCodes')} · {data.coverage.total}
                </DisclosureSummary>
                {page.groups.map(({ task, proof }, i) => (
                  <div key={i}>
                    {proof.kind === 'existing' ? (
                      <code>
                        #{i + 1} · {proof.path} · L{proof.line}
                      </code>
                    ) : (
                      <Button
                        shape="link"
                        variant="ghost"
                        onClick={() =>
                          locate({ task, path: proof.path, side: 'after', line: proof.line })
                        }
                      >
                        #{i + 1} · {proof.path} · L{proof.line}
                      </Button>
                    )}
                    <p>
                      {names.get(task)} · {proof.detail}
                    </p>
                    <small>{proof.codes.join(' · ')}</small>
                  </div>
                ))}
              </details>
              {page.report?.reviews.map((r) => (
                <details key={r.role}>
                  <DisclosureSummary>
                    {r.role} · {t(roleNames[r.role - 1])}　{t('ruleExceptions')} ·{' '}
                    {r.exceptions.length}
                  </DisclosureSummary>
                  <p>{r.summary}</p>
                  <small>
                    {t('ruleRead')} · {r.read.length}　
                    {r.read.map((i) => page.report?.codes[i]).join(' · ')}
                  </small>
                  {r.exceptions.map((e) => (
                    <p key={e.group + '-' + e.code}>
                      #{e.group} · {e.code}　{e.detail}
                    </p>
                  ))}
                </details>
              ))}
              {page.repair && (
                <>
                  <p>
                    {t('crRepairName')} #{page.repair.issue} · {page.repair.summary}
                  </p>
                  <small>
                    {[
                      page.repair.backend,
                      page.repair.tokens === null
                        ? t('codingUsage')
                        : page.repair.tokens + ' Token',
                    ].join(' · ')}
                  </small>
                </>
              )}
              {page.report && (
                <section className={css.stack}>
                  <strong>{t('crImpact')}</strong>
                  <p>{page.report.summary}</p>
                  <small>
                    {[
                      page.report.backend,
                      page.report.tokens === null
                        ? t('codingUsage')
                        : page.report.tokens + ' Token',
                    ].join(' · ')}
                  </small>
                  <details>
                    <DisclosureSummary>
                      {t('crProof')} · {page.report.checks.length}
                    </DisclosureSummary>
                    {page.report.checks.map(({ anchor, detail }) => (
                      <div key={anchor.task}>
                        <Button shape="link" variant="ghost" onClick={() => locate(anchor)}>
                          {names.get(anchor.task) ?? anchor.task.slice(0, 10)} · L{anchor.line}
                        </Button>
                        <p>{detail}</p>
                      </div>
                    ))}
                  </details>
                </section>
              )}
              <small>{t('crNoChecks')}</small>
              <div className={css.board}>
                <section className={css.stack}>
                  <Select
                    t={t}
                    id={uid + '-file'}
                    label={t('crFile')}
                    placeholder={t('crFile')}
                    value={file.path}
                    options={page.files.map((f) => ({ value: f.path, label: f.path }))}
                    onChange={selectFile}
                  />
                  <div className={css.bar}>
                    <small>{file.path}</small>
                    <Button variant="ghost" shape="link" onClick={() => expand(true)}>
                      {t('crCompare')}
                    </Button>
                  </div>
                  <Changes
                    file={file}
                    key={data.version + file.path}
                    selected={selected}
                    onPick={choose}
                    t={t}
                  />
                  {selected && (
                    <div className={css.snippet}>
                      <strong>
                        {t(selected.side === 'after' ? 'crAfter' : 'crBefore')} L{selected.line}
                      </strong>
                      <code>{file[selected.side]?.split('\n')[selected.line - 1]}</code>
                      {!disabled && !writing && (
                        <Button
                          variant="ghost"
                          shape="link"
                          onClick={() => {
                            write(true);
                            discuss(0);
                            edit('');
                          }}
                        >
                          {t('crWrite')}
                        </Button>
                      )}
                    </div>
                  )}
                  {!disabled &&
                    (!selected ? (
                      <small>{t('crSelectLine')}</small>
                    ) : (
                      issue === 0 &&
                      writing && (
                        <>
                          <Select
                            t={t}
                            id={uid + '-task'}
                            label={t('crTask')}
                            placeholder={t('crTask')}
                            value={task}
                            options={source.data.order.map((id) => ({
                              value: id,
                              label: names.get(id) ?? id.slice(0, 10),
                            }))}
                            onChange={assign}
                          />
                          <div className={css.bar}>
                            {levels.map((v) => (
                              <Button
                                key={v}
                                size="sm"
                                aria-pressed={level === v}
                                onClick={() => rate(v)}
                              >
                                {t(label(v))}
                              </Button>
                            ))}
                          </div>
                          {editor}
                          <Button
                            disabled={!message.trim()}
                            onClick={() =>
                              void call({
                                action: 'note',
                                stamp: data.stamp,
                                run,
                                finding: {
                                  anchor: { ...selected, task },
                                  level,
                                  message: message.trim(),
                                },
                              })
                            }
                          >
                            {t('crNote')}
                          </Button>
                        </>
                      )
                    ))}
                </section>
                <section className={css.stack}>
                  <div className={css.bar}>
                    <strong>
                      {t('crThread')} · {page.threads.length}
                    </strong>
                    <span>
                      {t('crPending')} {open.length}
                    </span>
                  </div>
                  {!sorted?.length && <small>{t('crNothing')}</small>}
                  {sorted?.map(({ thread, n }) => {
                    const {
                      finding: { anchor, level, message: body },
                      origin,
                      manual,
                    } = thread;
                    const same = origin === data.version;
                    const actions: Decision[] = ['reply', manual ? 'resolve' : 'dismiss'];
                    if (level === 'suggestion') actions.push('defer');
                    return (
                      <article className={css.thread} key={n}>
                        <div className={css.bar}>
                          <strong data-level={isOpen(thread) ? level : undefined}>
                            #{n} · {t(label(level))}
                          </strong>
                          <small>
                            {t(manual ? 'crManual' : 'crAgent')} · C{origin}
                          </small>
                        </div>
                        <small>{names.get(anchor.task) ?? anchor.task.slice(0, 10)}</small>
                        <Button
                          shape="row"
                          variant="value"
                          disabled={busy}
                          onClick={() => (same ? locate(anchor) : view(origin, anchor))}
                        >
                          {same ? '' : t('crAnchor') + ' · '}
                          {anchor.path} · {t(anchor.side === 'before' ? 'crBefore' : 'crAfter')} L
                          {anchor.line}
                        </Button>
                        <p>{body}</p>
                        {thread.events.map((e, i) => (
                          <div className={css.reply} key={i}>
                            <small>
                              C{e.version} · {t(label(e.action))}
                            </small>
                            <p>{e.text}</p>
                          </div>
                        ))}
                        {!disabled && isOpen(thread) && (
                          <>
                            <div className={css.bar}>
                              <Button
                                size="sm"
                                onClick={() => {
                                  discuss(issue === n ? 0 : n);
                                  write(false);
                                  edit('');
                                }}
                              >
                                {t(issue === n ? 'cancel' : 'crHandle')}
                              </Button>
                              {page.report && data.version < 128 && (
                                <Button size="sm" onClick={() => prepare(n)}>
                                  {t('crRepair')}
                                </Button>
                              )}
                            </div>
                            {issue === n && (
                              <>
                                {editor}
                                <div className={css.bar}>
                                  {actions.map((a) => (
                                    <Button
                                      key={a}
                                      size="sm"
                                      disabled={!message.trim()}
                                      onClick={() => decide(a)}
                                    >
                                      {t(label(a))}
                                    </Button>
                                  ))}
                                </div>
                              </>
                            )}
                          </>
                        )}
                      </article>
                    );
                  })}
                </section>
              </div>
            </>
          ))}
      </div>
    </StageSurface>
  );
}
