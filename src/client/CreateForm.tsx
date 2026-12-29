import { creationFieldError } from './creationFields';
import { CreationPreview } from './CreationPreview';
import { TraceForm } from './TraceForm';
import { workspaceErrors } from '../shared/errors/workspace';
import * as React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import type { CreationContext, CreatedDirectory } from '../shared/workspace';
import { AppError } from '../shared/workspace';
import type { Api } from './api';
import { errorText } from './errors';
import type { Translate } from './locale';
import css from './ui.module.css';
import { Button, Input } from './Controls';
import { Segments } from './Segments';
import { Icon } from './Icon';
import type { Workspace } from '../shared/workspace';
import { Select } from './Select';
import { DefaultsContext } from './DefaultsContext';
import { DatePicker, dateKey, parseDate } from './DatePicker';
import { Modal } from './Modal';
import {
  MIN_BRANCH_YEAR,
  MAX_BRANCH_YEAR,
  MAX_SEGMENT_BYTES,
  branchKinds,
  branchName,
  type BranchKind,
} from '../shared/branch';

function today(): string {
  return dateKey(new Date());
}

/** The form owns draft input; current branch/head/path remain server-issued preconditions. */
export function CreateForm({
  requirementTitle,
  workspaceTitle,
  context: initial,
  initialCreateBranch,
  initialBranchKind,
  intent,
  workspaceId: initialWorkspace,
  workspaces,
  api,
  t,
  onClose,
  onCreated,
  onExisting,
}: {
  requirementTitle?: string;
  workspaceTitle?: string;
  context: CreationContext;
  initialCreateBranch: boolean;
  initialBranchKind?: BranchKind;
  intent: 'locate' | 'create';
  workspaceId: string;
  workspaces?: readonly Workspace[];
  api: Api;
  t: Translate;
  onClose: () => void;
  onCreated: (created: CreatedDirectory, workspaceId: string, projectPath: string) => Promise<void>;
  onExisting: (context: CreationContext, workspaceId: string) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(initialWorkspace);
  const [manual, setManual] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [stale, setStale] = useState(false);
  const [createdBranch, setCreatedBranch] = useState<string>();
  const identity = intent === 'locate' ? initial.identity : null;
  const [context, setContext] = useState(initial);
  const prefill = identity?.developer || context.developer;
  const [developer, setDeveloper] = useState(prefill);
  const [date, setDate] = useState(identity?.date ?? today());
  const [title, setTitle] = useState(requirementTitle ?? identity?.title ?? '');
  const developerInput = useRef<HTMLInputElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const [attempted, setAttempted] = useState(false);
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  const developerError = creationFieldError(developer);
  const titleError = creationFieldError(title, date + '-');
  const remaining = MAX_SEGMENT_BYTES - bytes(date + '-' + title.trim());
  const [paste, setPaste] = useState<{ text: string; start: number; end: number }>();
  const developerInvalid = !!developerError || (attempted && !developer.trim());

  const pasteCaret = useRef<[number, number] | null>(null);
  React.useLayoutEffect(() => {
    const position = pasteCaret.current;
    if (position !== null) {
      titleInput.current?.setSelectionRange(...position);
      pasteCaret.current = null;
    }
  }, [title]);
  const [createBranch, setCreateBranch] = useState(initialCreateBranch && initial.canCreateBranch);
  const { documents } = React.useContext(DefaultsContext);
  const [branchKind, setBranchKind] = useState<BranchKind>(
    identity?.branchKind ?? initialBranchKind ?? documents.branchKind,
  );
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lifetime = useRef<AbortController | null>(null);
  // Unlike rendered busy state, this blocks a second submit before React commits the next render.
  const pending = useRef(false);
  const id = useId();
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const branch = branchName(branchKind, developer.trim(), date, title.trim());
  const invalidSlug = !!(createBranch && title.trim() && branch.endsWith('/' + date + '-'));
  const titleInvalid = !!titleError || invalidSlug || (attempted && !title.trim());
  const preview =
    developer.trim() &&
    title.trim() &&
    parseDate(date, MIN_BRANCH_YEAR, MAX_BRANCH_YEAR) &&
    !developerError &&
    !titleInvalid
      ? `${context.snapshot.projectPath}/${developer.trim()}/${date}-${title.trim()}/`
      : '';
  const relative = developer.trim() + '/' + date + '-' + title.trim();
  const exists = !!preview && context.snapshot.directories.some((item) => item.path === relative);
  const needsOwnBranch =
    requirementTitle !== undefined &&
    (!initial.identity || initialCreateBranch) &&
    !(createdBranch && context.branch === createdBranch && createdBranch === branch);
  const requiresBranch = needsOwnBranch || context.existingDirectory !== null || context.ambiguous;
  const missing = [
    (!developer.trim() || developerError) && t('developer'),
    !parseDate(date, MIN_BRANCH_YEAR, MAX_BRANCH_YEAR) && t('date'),
    (!title.trim() || titleInvalid) && t('summary'),
  ]
    .filter(Boolean)
    .join(' / ');
  function pasteSummary(event: React.ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    const input = event.currentTarget;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const space = input.maxLength - (input.value.length - (end - start));
    if (space <= 0) return;
    // Filter the clipboard fragment before applying the input limit. Preserve
    // typed text on both sides of the selection and never split a surrogate pair.
    const fragment = text
      .replace(/[^\p{L}\p{M}\p{N}-]/gu, '')
      .slice(0, space)
      .replace(/[\uD800-\uDBFF]$/, '');
    if (!fragment) return;
    const next = input.value.slice(0, start) + fragment + input.value.slice(end);
    const caret = start + fragment.length;
    if (next === title) {
      input.setSelectionRange(caret, caret);
      return;
    }
    // Let React commit the value so a subsequent clear is observed as an edit.
    setPaste(fragment === text ? undefined : { text: title, start, end });
    pasteCaret.current = [caret, caret];
    setTitle(next);
  }
  async function refresh(target = workspaceId) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || pending.current) {
      return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    setConfirm(false);
    setChecking(true);
    setStale(true);
    try {
      const value = await api.context(target, signal);
      if (signal.aborted) {
        return;
      }
      if (
        (intent === 'locate' || requirementTitle !== undefined) &&
        (value.snapshot.projectPath !== initial.snapshot.projectPath ||
          (value.branch !== initial.branch && value.branch !== createdBranch))
      ) {
        setError(t('branchTargetChanged'));
        return;
      }
      setContext(value);
      setStale(false);
      setWorkspaceId(target);
      if (!manual) setDeveloper(identity?.developer || value.developer);
      if (
        !value.canCreateBranch ||
        target !== workspaceId ||
        value.existingDirectory ||
        value.ambiguous
      ) {
        setCreateBranch(
          value.canCreateBranch && (needsOwnBranch || !!value.existingDirectory || value.ambiguous),
        );
      }
      if (intent === 'locate' && value.existingDirectory && requirementTitle === undefined) {
        onExisting(value, target);
      } else if (intent === 'locate' && value.ambiguous) {
        setError(t(workspaceErrors.locateAmbiguous));
      }
    } catch (cause) {
      if (!signal.aborted) {
        setError(errorText(cause, t));
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) {
        setBusy(false);
        setChecking(false);
      }
    }
  }
  async function submit() {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || pending.current) {
      return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const created = await api.create(
        workspaceId,
        {
          developer: developer.trim(),
          date,
          title: title.trim(),
          createBranch,
          branchKind,
          // Echo preflight state so an external Git or settings change cannot silently retarget creation.
          expectedBranch: context.branch,
          expectedHead: context.head,
          expectedProjectPath: context.snapshot.projectPath,
        },
        signal,
      );
      if (!signal.aborted) {
        await onCreated(created, workspaceId, context.snapshot.projectPath);
      }
    } catch (cause) {
      if (!signal.aborted) {
        setConfirm(false);
        setError(errorText(cause, t));
        if (
          cause instanceof AppError &&
          cause.code === workspaceErrors.directoryFailedBranchCreated
        ) {
          // The branch survived a filesystem failure; refresh its preconditions before another attempt.
          setCreateBranch(false);
          setCreatedBranch(branch);
          setStale(true);
          try {
            const value = await api.context(workspaceId, signal);
            if (!signal.aborted) {
              if (
                value.branch === branch &&
                value.snapshot.projectPath === context.snapshot.projectPath
              ) {
                setContext(value);
                setStale(false);
              }
            }
          } catch {
            /* Keep the explicit partial outcome until refresh succeeds. */
          }
        }
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) {
        setBusy(false);
      }
    }
  }
  if (diagnosing)
    return (
      <TraceForm
        {...{
          workspaceId,
          context,
          developer,
          date,
          api,
          t,
          onCreated,
          onClose,
          setDate,
          checking,
          stale,
        }}
        workspaceTitle={
          workspaces?.find((item) => item.id === workspaceId)?.title ??
          workspaceTitle ??
          workspaceId
        }
        refresh={() => void refresh()}
        refreshError={error}
        setDeveloper={(value) => {
          setDeveloper(value);
          setManual(true);
        }}
        onBack={() => setDiagnosing(false)}
      />
    );
  return (
    <Modal
      size="formDialog"
      t={t}
      title={t('createTitle')}
      titleIcon={<Icon kind="folder" />}
      headerAction={
        !confirm && (
          <Button
            size="sm"
            iconOnly
            variant="ghost"
            aria-label={t('closeCreation')}
            disabled={busy}
            onClick={onClose}
          >
            <Icon kind="close" size={16} />
          </Button>
        )
      }
      busy={busy}
      onClose={() => (confirm ? setConfirm(false) : onClose())}
      footer={
        <>
          <Button disabled={busy} onClick={() => (confirm ? setConfirm(false) : onClose())}>
            {t(confirm ? 'deskBack' : 'cancel')}
          </Button>
          {confirm ? (
            <Button variant="primary" disabled={busy} onClick={() => void submit()}>
              {t(busy ? 'creating' : 'confirmCreate')}
            </Button>
          ) : (
            <Button
              form={id + '-create-form'}
              variant="primary"
              type="submit"
              disabled={busy || stale || exists || (requiresBranch && !createBranch)}
            >
              {t(checking ? 'loading' : busy ? 'creating' : 'create')}
            </Button>
          )}
        </>
      }
    >
      {requirementTitle !== undefined && <p className={css.creationHint}>{t('prefillCloud')}</p>}
      {requirementTitle === undefined &&
        intent === 'locate' &&
        context.identity &&
        !context.existingDirectory && (
          <p className={css.creationHint}>{t('directoryMissingCreate')}</p>
        )}
      <form
        noValidate
        id={`${id}-create-form`}
        className={css.creationBody}
        onSubmit={(event) => {
          event.preventDefault();
          if (pending.current || confirm || stale || exists || (requiresBranch && !createBranch)) {
            return;
          }
          setAttempted(true);
          if (!preview) {
            const field =
              !developer.trim() || developerError
                ? developerInput.current
                : !parseDate(date, MIN_BRANCH_YEAR, MAX_BRANCH_YEAR)
                  ? event.currentTarget.elements.namedItem(id + '-date')
                  : titleInput.current;
            if (field instanceof HTMLInputElement) {
              field.focus({ preventScroll: true });
              field.scrollIntoView?.({ block: 'center' });
            }
            return;
          }
          if (createBranch) {
            setConfirm(true);
          } else {
            void submit();
          }
        }}
      >
        <div className={css.createTarget}>
          <label htmlFor={id + '-workspace'}>{t('workspace')}</label>
          {workspaces ? (
            <Select
              id={id + '-workspace'}
              t={t}
              label={t('workspace')}
              placeholder={t('workspace')}
              value={workspaceId}
              disabled={intent === 'locate' || confirm || busy}
              options={workspaces.map((item) => ({ value: item.id, label: item.title }))}
              onChange={(target) => {
                if (stale || target !== workspaceId) void refresh(target);
              }}
            />
          ) : (
            <strong>{workspaceTitle ?? workspaceId}</strong>
          )}
          <span data-devdoc-tip={context.snapshot.projectPath}>{context.snapshot.projectPath}</span>
        </div>
        <div className={css.branchInfo}>
          {t('currentBranch')}
          <Icon kind="branch" size={16} />
          <code>{context.branch ?? t(context.repository ? 'detached' : 'noGit')}</code>
          <Button
            variant="ghost"
            iconOnly
            size="sm"
            aria-label={t('refreshGit')}
            disabled={busy}
            onClick={() => void refresh()}
          >
            <Icon kind="refresh" size={16} />
          </Button>
        </div>
        <section className={css.createFields} aria-label={t('documentInfo')}>
          <div className={css.titleField}>
            <strong>{t('branchKind')}</strong>
            <Segments<BranchKind>
              label={t('branchKind')}
              value={branchKind}
              onChange={setBranchKind}
              disabled={busy || confirm}
              options={branchKinds.map((value) => ({
                value,
                label: t(value),
                icon: <Icon kind={value === 'feature' ? 'branch' : 'bug'} size={16} />,
              }))}
            />
          </div>
          {intent === 'create' && requirementTitle === undefined && branchKind === 'hotfix' && (
            <div className={css.titleField}>
              <Button
                disabled={
                  busy ||
                  confirm ||
                  stale ||
                  !context.canCreateBranch ||
                  !context.head ||
                  !context.branch
                }
                onClick={() => setDiagnosing(true)}
              >
                <Icon kind="bug" size={16} />
                {t('traceAction')}
              </Button>
              {!context.canCreateBranch && <span className={css.hint}>{t('traceBase')}</span>}
            </div>
          )}
          <div className={css.creationType}>
            <label htmlFor={`${id}-developer`}>{t('developer')}</label>
            <Input
              id={`${id}-developer`}
              ref={developerInput}
              endAction={
                manual && (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    disabled={busy || confirm}
                    tooltip={t('prefillReset')}
                    aria-label={t('prefillReset')}
                    onClick={() => {
                      setDeveloper(prefill);
                      setManual(false);
                      developerInput.current?.focus();
                    }}
                  >
                    <Icon kind="refresh" size={14} />
                  </Button>
                )
              }
              aria-invalid={developerInvalid || undefined}
              aria-describedby={developerInvalid ? `${id}-developer-error` : undefined}
              required
              maxLength={MAX_SEGMENT_BYTES}
              value={developer}
              disabled={busy || confirm}
              onChange={(event) => {
                setManual(true);
                setDeveloper(event.target.value);
              }}
            />
            {developerInvalid && (
              <span id={`${id}-developer-error`} className={css.fieldError} role="alert">
                {t(developerError ?? 'developerRequired')}
              </span>
            )}
          </div>
          <div className={css.creationType}>
            <label htmlFor={id + '-date'}>{t('date')}</label>
            <DatePicker
              minYear={MIN_BRANCH_YEAR}
              maxYear={MAX_BRANCH_YEAR}
              id={`${id}-date`}
              value={date}
              onChange={setDate}
              disabled={busy || confirm}
              t={t}
            />
          </div>
          <div className={`${css.creationType} ${css.titleField}`}>
            <label htmlFor={`${id}-title`}>{t('summary')}</label>
            <Input
              id={`${id}-title`}
              ref={titleInput}
              data-initial-focus
              aria-invalid={titleInvalid || undefined}
              aria-describedby={titleInvalid ? `${id}-title-error` : undefined}
              required
              maxLength={MAX_SEGMENT_BYTES}
              placeholder={t('summaryPlaceholder')}
              value={title}
              disabled={busy || confirm}
              onPaste={pasteSummary}
              onChange={(event) => {
                setPaste(undefined);
                setTitle(event.target.value);
              }}
            />
            {(paste || (remaining >= 0 && remaining <= 32)) && (
              <div className={css.inlineFeedback} role="status">
                {paste && (
                  <>
                    {t('pasteClean')}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy || confirm}
                      onClick={() => {
                        pasteCaret.current = [paste.start, paste.end];
                        setTitle(paste.text);
                        setPaste(undefined);
                        titleInput.current?.focus();
                      }}
                    >
                      {t('pasteUndo')}
                    </Button>
                  </>
                )}
                {remaining >= 0 && remaining <= 32 && (
                  <span>{t('leftBytes', { count: remaining })}</span>
                )}
              </div>
            )}
            {titleInvalid && (
              <span id={`${id}-title-error`} className={css.fieldError} role="alert">
                {t(titleError ?? (invalidSlug ? 'badBranchTitle' : 'summaryRequired'))}
              </span>
            )}
          </div>
          <div className={css.titleField}>
            <strong>{t('deskStrategy')}</strong>
            <Segments
              label={t('deskStrategy')}
              value={createBranch ? 'new' : 'current'}
              disabled={busy || confirm}
              onChange={(value) => setCreateBranch(value === 'new')}
              options={[
                { value: 'current', label: t('deskCurrent'), disabled: requiresBranch },
                { value: 'new', label: t('createBranch'), disabled: !context.canCreateBranch },
              ]}
            />
          </div>
        </section>
        {requiresBranch && (
          <p className={css.hint}>
            {t(needsOwnBranch ? 'yxBranchRequired' : 'newDirectoryNeedsBranch')}
          </p>
        )}
        {!context.canCreateBranch && <p className={css.hint}>{t('branchUnavailableHint')}</p>}
        {checking && <p role="status">{t('waitForCheck')}</p>}
        {stale && !checking && <p className={css.hint}>{t('preflightRequired')}</p>}
        <CreationPreview
          t={t}
          path={preview}
          branch={branch}
          current={context.branch}
          createBranch={createBranch}
          confirm={confirm}
          missing={missing ? t('previewMissing', { fields: missing }) : t('previewEmpty')}
          openExisting={
            exists && !busy && !stale && requirementTitle === undefined
              ? () => onExisting({ ...context, existingDirectory: relative }, workspaceId)
              : undefined
          }
        />
        {exists && (
          <p role="alert" className={css.message}>
            {t('DIRECTORY_EXISTS')}
          </p>
        )}
        {error && (
          <p role="alert" className={css.message}>
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
