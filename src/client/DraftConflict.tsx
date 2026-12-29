import { errorText } from './errors';
import * as React from 'react';
import { Button } from './Controls';
import { Modal } from './Modal';
import { TextDiff } from './TextDiff';
import { compareText } from './textReview';
import type { Translate } from './locale';
import css from './files.module.css';

export function DraftConflict({
  path,
  text,
  disk,
  t,
  reload,
  locked,
}: {
  path: string;
  text: string;
  disk: string;
  t: Translate;
  reload: (signal: AbortSignal) => Promise<void>;
  locked: boolean;
}) {
  const [action, show] = React.useState<'diff' | 'reload' | 'keep'>();
  const [checking, setChecking] = React.useState(false);
  const [error, setError] = React.useState('');
  const owner = React.useRef<AbortController>(undefined);
  React.useEffect(() => () => owner.current?.abort(), []);
  async function confirm() {
    if (locked || owner.current) return;
    const controller = new AbortController();
    owner.current = controller;
    setChecking(true);
    setError('');
    try {
      await reload(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause, t));
    } finally {
      owner.current = undefined;
      if (!controller.signal.aborted) {
        setChecking(false);
        show(undefined);
      }
    }
  }
  const difference = React.useMemo(
    () => (action === 'diff' ? compareText(disk, text) : null),
    [action, disk, text],
  );
  return (
    <div className={css.editorFeedback} role="alert">
      {error || t('entryConflict')}{' '}
      <Button size="sm" onClick={() => show('diff')}>
        {t('compareDraft')}
      </Button>
      {action !== 'keep' && (
        <Button size="sm" onClick={() => show('keep')}>
          {t('keepDraft')}
        </Button>
      )}
      <Button disabled={locked} size="sm" onClick={() => show('reload')}>
        {t('reloadDisk')}
      </Button>
      {difference && (
        <TextDiff
          t={t}
          comparison={difference}
          fileName={path}
          beforeLabel={t('diskCopy')}
          afterLabel={t('localCopy')}
          onBack={() => show(undefined)}
        />
      )}
      {action === 'reload' && (
        <Modal
          size="compact"
          showCancel
          title={t('reloadDisk')}
          busy={checking}
          t={t}
          onClose={() => show(undefined)}
          footer={
            <Button disabled={locked || checking} tone="danger" onClick={() => void confirm()}>
              {t('reloadDisk')}
            </Button>
          }
        >
          {path} · {t('reloadConfirm')}
        </Modal>
      )}
    </div>
  );
}
