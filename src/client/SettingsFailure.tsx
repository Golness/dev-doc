import * as React from 'react';
import { Button } from './Controls';
import { Modal } from './Modal';
import type { Translate } from './locale';
import css from './settings.module.css';

export function SettingsFailure({
  error,
  t,
  reload,
  busy,
  dirty,
  stale,
}: {
  error: string;
  t: Translate;
  reload: () => void;
  busy: boolean;
  dirty: boolean;
  stale?: boolean;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = React.useState(false);
  const [kept, keep] = React.useState(false);
  React.useEffect(() => {
    keep(false);
    setConfirm(false);
    const alert = ref.current;
    if (!alert || busy) return;
    const field = alert
      .closest('[role="tabpanel"]')
      ?.querySelector<HTMLElement>('[aria-invalid="true"]:not(:disabled)');
    if (!alert.closest('[hidden]')) (field ?? alert).focus();
  }, [error, busy]);
  return (
    <div className={css.error} ref={ref} tabIndex={-1} role="alert">
      <p>{error}</p>
      {stale && !dirty && (
        <Button disabled={busy} size="sm" onClick={reload}>
          {t('configReload')}
        </Button>
      )}
      {dirty && (
        <>
          <Button disabled={busy} size="sm" onClick={() => keep(true)}>
            {t('configKeep')}
          </Button>
          <Button disabled={busy} size="sm" onClick={() => setConfirm(true)}>
            {t('configReload')}
          </Button>
          {kept && <span>{t('keptEdits')}</span>}
        </>
      )}
      {confirm && (
        <Modal
          size="compact"
          showCancel
          busy={busy}
          title={t('configReload')}
          t={t}
          onClose={() => setConfirm(false)}
          footer={
            <Button
              tone="danger"
              disabled={busy}
              onClick={() => {
                setConfirm(false);
                reload();
              }}
            >
              {t('configReload')}
            </Button>
          }
        >
          {t('configResetConfirm')}
        </Modal>
      )}
    </div>
  );
}
