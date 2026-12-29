import * as React from 'react';
import { Button } from './Controls';
import { CopyButton } from './CopyButton';
import type { Translate } from './locale';
import css from './ui.module.css';

export function CreationPreview({
  t,
  path,
  branch,
  current,
  createBranch,
  missing,
  confirm,
  openExisting,
}: {
  t: Translate;
  path: string;
  branch: string;
  current: string | null;
  createBranch: boolean;
  missing: string;
  confirm: boolean;
  openExisting?: () => void;
}) {
  const target = createBranch ? (path ? branch : '') : current;
  const notice = React.useRef<HTMLParagraphElement>(null);
  React.useLayoutEffect(() => {
    if (confirm && notice.current) {
      notice.current.focus({ preventScroll: true });
      notice.current.scrollIntoView?.({ block: 'start' });
    }
  }, [confirm]);
  return (
    <section className={css.createPreview} aria-label={t('preview')}>
      {confirm && (
        <p role="status" ref={notice} tabIndex={-1}>
          {t('branchConfirmHint', { from: current ?? '', to: branch })}
        </p>
      )}
      <dl className={css.creationPreview}>
        <dt>{t('directoryName')}</dt>
        <dd>
          <code>{path || missing}</code>
          {path && <CopyButton compact value={path} label={t('copyPath')} t={t} />}
        </dd>
        <dt>{t(createBranch ? 'newBranch' : 'currentBranch')}</dt>
        <dd>
          <code>{target || (createBranch ? missing : '—')}</code>
          {target && <CopyButton compact value={target} label={t('copyBranch')} t={t} />}
        </dd>
      </dl>
      {openExisting && (
        <Button size="sm" onClick={openExisting}>
          {t('openExisting')}
        </Button>
      )}
    </section>
  );
}
