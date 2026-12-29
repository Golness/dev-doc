import * as React from 'react';
import { Button } from './Controls';
import { Modal } from './Modal';
import type { Translate } from './locale';

export function PathChange({
  title,
  from,
  to,
  t,
  cancel,
  apply,
}: {
  title: string;
  from: string;
  to: string;
  t: Translate;
  cancel: () => void;
  apply: () => void;
}) {
  return (
    <Modal
      title={t('pathImpact')}
      t={t}
      onClose={cancel}
      footer={
        <>
          <Button data-initial-focus onClick={cancel}>
            {t('cancel')}
          </Button>
          <Button variant="primary" onClick={apply}>
            {t('applyPath')}
          </Button>
        </>
      }
    >
      <strong>{title}</strong>
      <p>
        {from} → {to}
      </p>
      <p>{t('pathImpactNote')}</p>
    </Modal>
  );
}
