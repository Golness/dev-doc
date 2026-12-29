import * as React from 'react';
import { Skeleton } from './StateGuide';
import { useEffect, useId, useRef, useState } from 'react';
import {
  parseTraceRequest,
  parseTraceResult,
  traceEnvironments,
  validTrace,
  type TraceEnvironment,
} from '../shared/trace';
import { parseJob, type AgentJob } from '../shared/agentJobs';
import type { CreationContext, CreatedDirectory } from '../shared/workspace';
import { type Api, request } from './api';
import { AgentProgress, agentRequest } from './agentJobs';
import { Button, Checkbox, DisclosureSummary, Input, TextArea } from './Controls';
import { Modal } from './Modal';
import { Icon } from './Icon';
import { creationFieldError } from './creationFields';
import { DatePicker, parseDate } from './DatePicker';
import { MIN_BRANCH_YEAR, MAX_BRANCH_YEAR, MAX_SEGMENT_BYTES } from '../shared/branch';
import { TraceContinuation } from './TraceContinuation';
import { Segments } from './Segments';
import { errorText } from './errors';
import type { Translate } from './locale';
import css from './ui.module.css';

type Report = ReturnType<typeof parseTraceResult> & { text: string };
type Props = {
  workspaceId: string;
  context: CreationContext;
  developer: string;
  setDeveloper: (value: string) => void;
  setDate: (value: string) => void;
  workspaceTitle: string;
  refresh: () => void;
  refreshError: string;
  stale: boolean;
  checking: boolean;
  date: string;
  api: Api;
  t: Translate;
  onBack: () => void;
  onClose: () => void;
  onCreated: (created: CreatedDirectory, workspaceId: string, projectPath: string) => Promise<void>;
};

export function TraceForm({
  workspaceId,
  context,
  developer: name,
  setDeveloper: setName,
  setDate,
  workspaceTitle,
  refresh,
  refreshError,
  stale,
  checking,
  date,
  api,
  t,
  onBack,
  onClose,
  onCreated,
}: Props) {
  const id = useId();
  const [trace, setTrace] = useState('');
  const developerError =
    creationFieldError(name) ??
    (name.trim() && !/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_.-]*$/u.test(name.trim())
      ? 'invalidCreationPart'
      : undefined);
  const invalidTrace = !!trace && !validTrace(trace.trim());
  const dateValid = !!parseDate(date, MIN_BRANCH_YEAR, MAX_BRANCH_YEAR);
  const [environment, setEnvironment] = useState<TraceEnvironment | ''>('');
  const [incident, setIncident] = useState('');
  const [clock, setClock] = useState('');
  const incidentInvalid =
    !!(incident || clock) &&
    (!parseDate(incident, 1000, 9999) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock));
  const [symptom, setSymptom] = useState('');
  const [approved, setApproved] = useState(false);
  const [repair, setRepair] = useState(true);
  const [job, setJob] = useState<AgentJob>();
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const lock = useRef(false);
  const key = useRef<{ body: string; key: string } | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const {
    branch,
    head,
    snapshot: { projectPath },
  } = context;
  const active = job && !job.terminal;
  const loading = job?.status === 'succeeded' && !report;
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const watch = active ? job.id : undefined;
  useEffect(() => {
    if (!watch) return;
    const progress = new AgentProgress();
    progress.subscribe(workspaceId, watch, (event) => {
      if ('error' in event) setError(t(event.error));
      else {
        setError('');
        setJob(event.job);
      }
    });
    return () => progress.close();
  }, [workspaceId, watch, t, reload]);
  useEffect(() => {
    if (job?.status !== 'succeeded') return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const result = parseTraceResult(job.result);
      const file = await api.file(
        workspaceId,
        result.directory,
        'diagnosis.md',
        signal,
        projectPath,
      );
      if (!signal.aborted) setReport({ ...result, text: file.text });
    })().catch((cause: unknown) => {
      if (!signal.aborted) setError(errorText(cause, t));
    });
    return () => controller.abort();
  }, [api, workspaceId, projectPath, job, t, reload]);

  async function submit() {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || lock.current || loading || report) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      if (job && !job.terminal) {
        const response = await agentRequest(
          {
            operation: 'cancelAgentJob',
            workspaceId,
            id: job.id,
            attempt: job.attempt,
            key: crypto.randomUUID(),
          },
          signal,
        );
        if (!signal.aborted && 'id' in response) setJob(response);
        return;
      }
      if (
        checking ||
        stale ||
        developerError ||
        incidentInvalid ||
        !dateValid ||
        !context.canCreateBranch ||
        !approved ||
        !environment
      )
        return;
      const body = {
        operation: 'startDiagnosis',
        workspaceId,
        project: projectPath,
        branch,
        head,
        developer: name.trim(),
        date,
        traceId: trace.trim(),
        environment,
        time: incident ? new Date(incident + 'T' + clock).toISOString() : '',
        symptom: symptom.trim(),
        mode: repair ? 'repair' : 'report',
        approved,
      };
      const identity = JSON.stringify(body);
      if (key.current?.body !== identity)
        key.current = { body: identity, key: crypto.randomUUID() };
      let command;
      try {
        command = parseTraceRequest({ ...body, key: key.current.key });
      } catch {
        setError(t('traceInvalid'));
        return;
      }
      const next = parseJob(await (api.request ?? request)(command, signal));
      if (!signal.aborted) {
        key.current = undefined;
        setJob(next);
      }
    } catch (cause) {
      if (!signal.aborted) setError(errorText(cause, t));
    } finally {
      lock.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  const disabled = !!active || busy || !!loading || checking;
  const unavailable = stale || !context.canCreateBranch || !branch || !head;
  const environmentLabel = environment.toUpperCase();
  return (
    <Modal
      t={t}
      size="formDialog"
      titleIcon={<Icon kind="bug" />}
      title={t(report || loading ? 'traceReport' : 'traceAction')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button disabled={busy} onClick={active || loading || report ? onClose : onBack}>
            {t(active || loading || report ? 'close' : 'deskBack')}
          </Button>
          {error && (active || loading) && (
            <Button
              onClick={() => {
                setError('');
                setReload((v) => v + 1);
              }}
            >
              {t('traceRead')}
            </Button>
          )}
          {active && (
            <Button disabled={busy || job.status === 'cancelling'} onClick={() => void submit()}>
              {t('solutionStop')}
            </Button>
          )}
          {!report && !active && !loading && (
            <Button
              variant="primary"
              type="submit"
              form={id}
              disabled={
                disabled ||
                unavailable ||
                !approved ||
                !environment ||
                !name.trim() ||
                !!developerError ||
                incidentInvalid ||
                !dateValid ||
                !validTrace(trace.trim())
              }
            >
              {t('traceStart')}
              {environment === 'prod' ? ' · PROD' : ''}
            </Button>
          )}
        </>
      }
    >
      <div className={css.createTarget}>
        <strong>{t('workspace')}</strong>
        <strong>{workspaceTitle}</strong>
        <span data-devdoc-tip={projectPath}>{projectPath}</span>
      </div>
      {report ? (
        <>
          <TraceContinuation
            {...{ api, t, workspaceId, projectPath }}
            directory={report.directory}
            onOpen={() =>
              onCreated(
                { kind: 'created', directory: report.directory, branch, branchCreated: false },
                workspaceId,
                projectPath,
              )
            }
          />
          <TextArea aria-label={t('traceReport')} readOnly rows={18} value={report.text} />
        </>
      ) : loading ? (
        !error && <Skeleton layout="document" label={t('loading')} />
      ) : (
        <form
          id={id}
          className={css.creationBody}
          onSubmit={(event) => {
            event.preventDefault();
            if (!active) void submit();
          }}
        >
          <div className={css.branchInfo}>
            {t('currentBranch')} <Icon kind="branch" size={16} />
            <code>
              {checking ? t('loading') : (branch ?? t(context.repository ? 'detached' : 'noGit'))} ·{' '}
              {head?.slice(0, 10)}
            </code>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              aria-label={t('refreshGit')}
              disabled={disabled}
              onClick={() => {
                setApproved(false);
                refresh();
              }}
            >
              <Icon kind="refresh" size={16} />
            </Button>
          </div>
          {!checking && unavailable && (
            <p role="alert" className={css.message}>
              {refreshError || t('traceBase')}
            </p>
          )}
          <section className={css.createFields} aria-label={t('traceAction')}>
            <label className={css.titleField}>
              Trace ID
              <Input
                autoComplete="off"
                value={trace}
                required
                disabled={disabled}
                maxLength={256}
                aria-invalid={invalidTrace || undefined}
                aria-describedby={invalidTrace ? id + '-trace-error' : undefined}
                onChange={(e) => {
                  setApproved(false);
                  setTrace(e.target.value);
                }}
              />
              {invalidTrace && (
                <span id={id + '-trace-error'} role="alert" className={css.fieldError}>
                  {t('traceInvalidId')}
                </span>
              )}
            </label>
            <div className={css.titleField}>
              <strong>{t('traceEnvironment')}</strong>
              <Segments
                label={t('traceEnvironment')}
                value={environment}
                options={traceEnvironments.map((value) => ({ value, label: value.toUpperCase() }))}
                disabled={disabled}
                onChange={(v) => {
                  if (v === environment) return;
                  setEnvironment(v);
                  setApproved(false);
                }}
              />
            </div>
            <label className={css.creationType}>
              {t('developer')}
              <Input
                value={name}
                maxLength={MAX_SEGMENT_BYTES}
                aria-invalid={!!developerError || undefined}
                aria-describedby={developerError ? id + '-dev-error' : undefined}
                required
                disabled={disabled}
                onChange={(e) => {
                  setApproved(false);
                  setName(e.target.value);
                }}
              />
              {developerError && (
                <span id={id + '-dev-error'} role="alert" className={css.fieldError}>
                  {t(developerError)}
                </span>
              )}
            </label>
            <div className={css.creationType}>
              <label htmlFor={id + '-date'}>{t('date')}</label>
              <DatePicker
                minYear={MIN_BRANCH_YEAR}
                maxYear={MAX_BRANCH_YEAR}
                id={id + '-date'}
                value={date}
                onChange={(value) => {
                  setApproved(false);
                  setDate(value);
                }}
                disabled={disabled}
                t={t}
              />
            </div>
          </section>
          <details>
            <DisclosureSummary>{t('traceMore')}</DisclosureSummary>
            <div className={css.createFields}>
              <div className={css.creationType}>
                <label htmlFor={id + '-incident'}>{t('traceDate')}</label>
                <DatePicker
                  id={id + '-incident'}
                  optional
                  label={t('traceDate')}
                  value={incident}
                  onChange={(value) => {
                    setIncident(value);
                    setApproved(false);
                  }}
                  disabled={disabled}
                  t={t}
                />
              </div>
              <label className={css.creationType}>
                {t('traceTime')}
                <Input
                  placeholder="HH:mm"
                  value={clock}
                  maxLength={5}
                  aria-invalid={incidentInvalid || undefined}
                  aria-describedby={incidentInvalid ? id + '-clock-error' : undefined}
                  disabled={disabled}
                  onChange={(e) => {
                    setClock(e.target.value);
                    setApproved(false);
                  }}
                />
              </label>
              <label className={css.titleField}>
                {t('traceSymptom')}
                <Input
                  value={symptom}
                  maxLength={500}
                  disabled={disabled}
                  onChange={(e) => {
                    setSymptom(e.target.value);
                    setApproved(false);
                  }}
                />
              </label>
            </div>
          </details>
          {incidentInvalid && (
            <span id={id + '-clock-error'} role="alert" className={css.fieldError}>
              {t('traceTimeInvalid')}
            </span>
          )}
          {repair && environment && dateValid && name.trim() && !developerError && (
            <section className={css.createPreview} aria-label={t('preview')}>
              <div className={css.branchInfo}>
                {t('newBranch')}
                <code>
                  hotfix/{name.trim()}/{date}-trace-{environment}-…
                </code>
              </div>
              <span className={css.creationHint}>{t('traceTargetHint')}</span>
            </section>
          )}
          <p className={css.creationHint}>{t('traceHint')}</p>
          <label>
            <Checkbox
              checked={repair}
              disabled={disabled}
              onChange={(e) => {
                setRepair(e.target.checked);
                setApproved(false);
              }}
            />{' '}
            {t('traceRepair')}
          </label>
          <label>
            <Checkbox
              checked={approved}
              disabled={disabled || !!unavailable || !environment}
              onChange={(e) => setApproved(e.target.checked)}
            />{' '}
            {environmentLabel && <strong>{environmentLabel} · </strong>}
            {t('traceApprove')}
          </label>
        </form>
      )}
      {active && (
        <p role="status">{t(job.status === 'cancelling' ? 'solutionStopping' : 'traceRunning')}</p>
      )}
      {job?.terminal && job.status !== 'succeeded' && (
        <p role="alert">{t(job.error ?? 'solutionStopped')}</p>
      )}
      {error && (
        <p role="alert" className={css.message}>
          {error}
        </p>
      )}
    </Modal>
  );
}
