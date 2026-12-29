import { automaticStages, type AutomaticStage } from '../shared/delivery';
import { Select } from './Select';
import * as React from 'react';
import type { SolutionPage, SolutionTarget } from '../shared/solution';
import { Button, Checkbox } from './Controls';
import { Modal } from './Modal';
import type { Translate } from './locale';
import css from './solution.module.css';
export function PlanningScope({
  page,
  workspace,
  target,
  t,
  start,
  busy,
  close,
  error,
}: {
  workspace: string;
  target: SolutionTarget;
  t: Translate;
  page: Pick<SolutionPage, 'baseline' | 'backend'>;
  busy: boolean;
  error: string;
  close: () => void;
  start: (through: AutomaticStage) => void;
}) {
  const [approved, approve] = React.useState(false);
  const scopeId = React.useId();
  const [through, limit] = React.useState<AutomaticStage>('draft');
  const { baseline } = page;
  return (
    <Modal
      t={t}
      title={t('chainAuto')}
      busy={busy}
      onClose={close}
      showCancel
      footer={
        <Button variant="primary" disabled={busy || !approved} onClick={() => start(through)}>
          {t('chainAuthorize')}
        </Button>
      }
    >
      <strong>{workspace}</strong>
      <p className={css.info}>
        {[target.expectedProjectPath, target.directory, target.path].join('/')} ·{' '}
        {baseline.version.slice(0, 12)}
        <br />
        {baseline.branch} · {baseline.head.slice(0, 12)}
        <br />
        {t('solutionBackend')} · {page.backend}
      </p>
      <p>{t('projectSources')}</p>
      <label htmlFor={scopeId}>{t('chainThrough')}</label>
      <Select
        t={t}
        id={scopeId}
        label={t('chainThrough')}
        value={through}
        disabled={busy}
        placeholder={t('chainThrough')}
        options={automaticStages.map((value) => ({ value, label: t('chainLimit_' + value) }))}
        onChange={(value) => {
          approve(false);
          limit(automaticStages.find((stage) => stage === value) ?? 'draft');
        }}
      />
      {through !== 'draft' && (
        <p className={css.info}>
          {t('chainAdoptHint')}
          {automaticStages.indexOf(through) >= 2 && ' ' + t('chainConfirmHint')}
          {automaticStages.indexOf(through) >= 3 && ' ' + t('chainCodeHint')}
          {automaticStages.indexOf(through) >= 4 && ' ' + t('chainReviewHint')}
          {through === 'repair' && ' ' + t('chainRepairHint')}
        </p>
      )}
      <label className={css.check}>
        <Checkbox checked={approved} disabled={busy} onChange={(e) => approve(e.target.checked)} />
        {t(through === 'draft' ? 'chainConsent' : 'chainDelegated')}
      </label>
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
