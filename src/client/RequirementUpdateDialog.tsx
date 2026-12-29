import * as React from 'react';
import { Skeleton } from './StateGuide';
import type { Translate } from './locale';
import type { UpdateDialogState } from './requirementTarget';
import { sidecars } from '../shared/yunxiao';
import type { Workspace } from '../shared/workspace';
import { Button } from './Controls';
import { Modal } from './Modal';
import css from './ui.module.css';

export function RequirementUpdateDialog({
  dialog,
  workspace,
  serial,
  t,
  close,
  confirm,
  retry,
}: {
  dialog: UpdateDialogState;
  workspace: Workspace;
  serial: string;
  t: Translate;
  close: () => void;
  confirm: () => void;
  retry: () => void;
}) {
  const destination = dialog.step === 'checking' ? undefined : dialog.preview?.destination;
  const targetPath = destination
    ? [destination.projectPath, destination.directory, destination.path].join('/')
    : '';
  return (
    <Modal
      size="compact"
      title={t('yxConfirmTitle')}
      t={t}
      busy={dialog.step === 'saving'}
      onClose={close}
      footer={
        <>
          <Button data-initial-focus disabled={dialog.step === 'saving'} onClick={close}>
            {t(dialog.step === 'failed' ? 'close' : 'cancel')}
          </Button>
          {dialog.step === 'failed' && (
            <Button variant="primary" onClick={retry}>
              {t('retryCheckUpdate')}
            </Button>
          )}
          {dialog.step === 'ready' && (
            <Button tone="danger" onClick={confirm}>
              {t('yxUpdateConfirm')}
            </Button>
          )}
        </>
      }
    >
      {dialog.step === 'failed' ? (
        <div className={css.creationGuide}>
          <strong>
            {serial} · {workspace.title}
          </strong>
          {targetPath && <code>{targetPath}</code>}
          <p role="alert">{dialog.message}</p>
        </div>
      ) : dialog.step === 'checking' ? (
        <Skeleton layout="document" label={t('loading')} />
      ) : (
        <div className={css.creationGuide}>
          <strong>
            {serial} · {dialog.preview.subject}
          </strong>
          <span>{targetPath}</span>
          <p>
            {workspace.title} · {workspace.path}
          </p>
          <code>{dialog.preview.destination.branch}</code>
          <span>
            {t('cloudTarget')} · {[dialog.preview.destination.path, ...sidecars].join(' · ')}
          </span>
          <p>{t('yxUpdateWarning')}</p>
          {dialog.step === 'saving' && <p role="status">{t('yxUpdating')}</p>}
        </div>
      )}
    </Modal>
  );
}
