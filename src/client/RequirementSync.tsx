import { RequirementUpdateDialog } from './RequirementUpdateDialog';
import * as React from 'react';
import { useRequirementSync, type SyncProps } from './useRequirementSync';
export type { SyncProps } from './useRequirementSync';
import { Skeleton } from './StateGuide';
import { CreateForm } from './CreateForm';
import { Button, Input, Checkbox } from './Controls';
import { RuleActionButton } from './RuleActionButton';
import { Modal } from './Modal';
import css from './ui.module.css';

export function RequirementSync(props: SyncProps & { onDesign?: () => void }) {
  const { workspace, api, t, onSettings, onManual, current, onClose } = props;
  const {
    id,
    automatic,
    setAutomatic,
    link,
    linked,
    imported,
    creation,
    setCreation,
    serial,
    setSerial,
    readError,
    reading,
    busy,
    disabled,
    error,
    setError,
    retry,
    setRetry,
    pull,
    submit,
    update,
  } = useRequirementSync(props);
  if (creation?.step === 'form') {
    const { context, item, title, createBranch, parse } = creation;
    return (
      <CreateForm
        context={context}
        intent={createBranch ? 'create' : 'locate'}
        initialCreateBranch={createBranch}
        requirementTitle={title}
        workspaceId={workspace.id}
        workspaceTitle={workspace.title}
        api={api}
        t={t}
        onClose={() => setCreation(undefined)}
        onCreated={(created, _id, project) => pull(parse, item, { ...created, project })}
        onExisting={() => void pull(parse, item)}
      />
    );
  }
  const form = (
    <form
      className={current ? css.creationType : css.fetchRequirement}
      onSubmit={(e) => {
        e.preventDefault();
        submit(true);
      }}
    >
      <div className={css.creationType}>
        <label htmlFor={id}>{t('yxNumber')}</label>
        <div className={css.controlRow}>
          <Input
            id={id}
            placeholder={t('yxNumberExample')}
            required
            maxLength={61}
            value={serial}
            disabled={busy}
            readOnly={reading || !!retry || linked}
            autoFocus={current?.hasRaw}
            data-initial-focus
            aria-describedby={id + '-hint'}
            onChange={(e) => {
              setError('');
              setSerial(e.target.value.trim().toUpperCase());
            }}
          />
          <RuleActionButton
            t={t}
            kind={imported ? 'update' : 'pull'}
            disabled={disabled}
            busyLabel={busy ? t('yxPulling') : undefined}
            onAction={submit}
          />
        </div>
        <p className={css.hint} id={id + '-hint'}>
          {t(imported ? 'yxSyncHint' : current ? 'yxLocalHint' : 'yxHint')}
        </p>
        {!current && (
          <label className={css.controlRow}>
            <Checkbox
              checked={automatic}
              disabled={busy}
              onChange={(e) => setAutomatic(e.target.checked)}
            />
            {t('chainPull')}
          </label>
        )}
        {link && (
          <a href={link} target="_blank" rel="noopener noreferrer">
            {t('cloudOriginal')}
          </a>
        )}
        {current && !serial && !error && <p role="status">{t('yxNoSerial')}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className={css.requirementActions}>
        {retry ? (
          <>
            <p role="status">
              {t('cloudPartial')} {retry.created.project}/{retry.created.directory}
            </p>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void pull(retry.parse, retry.item, retry.created)}
            >
              {t('cloudRetry')}
            </Button>
            <Button disabled={busy} onClick={() => setRetry(undefined)}>
              {t('cloudReselect')}
            </Button>
          </>
        ) : (
          !current && (
            <>
              {props.onTake && (
                <Button size="sm" disabled={busy} onClick={props.onTake}>
                  {t('chainTake')}
                </Button>
              )}
              {props.onDesign && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={props.onDesign}>
                  {t('writingDesign')}
                </Button>
              )}
              {onManual && (
                <Button size="sm" disabled={busy} onClick={onManual}>
                  {t('writeManual')}
                </Button>
              )}
              <Button
                size="sm"
                disabled={disabled}
                onClick={() => void pull(false, undefined, undefined, true)}
              >
                {t('cloudCreate')}
              </Button>
            </>
          )
        )}
        <Button size="sm" disabled={busy} onClick={() => onSettings('yunxiao')}>
          {t('yxConfigure')}
        </Button>
      </div>
    </form>
  );
  if (current && update.dialog) {
    return (
      <RequirementUpdateDialog
        {...update}
        dialog={update.dialog}
        workspace={workspace}
        serial={serial}
        t={t}
      />
    );
  }
  if (current)
    return (
      <Modal
        title={t(reading || readError ? 'yxSync' : imported ? 'yxUpdateTitle' : 'yxStart')}
        t={t}
        busy={busy}
        onClose={onClose}
      >
        {reading ? (
          <Skeleton layout="settings" label={t('loading')} />
        ) : readError ? (
          <p role="alert">{readError}</p>
        ) : (
          form
        )}
      </Modal>
    );
  return (
    <section className={css.creation} aria-label={t('requirement')} aria-busy={busy}>
      <header className={css.creationHeader}>
        <h2>{t('requirement')}</h2>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t('close')}
        </Button>
      </header>
      <div className={css.requirementEntry}>
        <h3>{t('yxStart')}</h3>
        {form}
      </div>
      {creation?.step === 'prompt' && (
        <Modal
          title={t(creation.createBranch ? 'yxNeedBranch' : 'yxNeedDirectory')}
          t={t}
          onClose={() => setCreation(undefined)}
          footer={
            <>
              <Button onClick={() => setCreation(undefined)}>{t('cancel')}</Button>
              <Button variant="primary" onClick={() => setCreation({ ...creation, step: 'form' })}>
                {t('yxGoCreate')}
              </Button>
            </>
          }
        >
          <div className={css.creationGuide}>
            <strong>
              {serial} · {creation.item.subject}
            </strong>
            <p>
              {t(
                !creation.context.identity
                  ? 'yxBranchUnrecognized'
                  : creation.createBranch
                    ? 'yxBranchMismatch'
                    : 'yxDirectoryMissing',
                { branch: creation.context.branch ?? t('detached') },
              )}
            </p>
            <ol>
              <li>{t(creation.title ? 'yxReviewDetails' : 'yxEnterDetails')}</li>
              <li>{t(creation.createBranch ? 'yxConfirmBranch' : 'yxCreateDirectory')}</li>
              <li>{t('yxResumePull')}</li>
            </ol>
          </div>
        </Modal>
      )}
    </section>
  );
}
