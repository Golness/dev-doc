import * as React from 'react';
import { Modal } from './Modal';
import { Button } from './Controls';
import type { DoctorResult } from '../shared/openvikingManagement';
import type { Translate } from './locale';
import css from './settings.module.css';
export function DoctorResults({
  doctor,
  scope,
  t,
  close,
  retry,
  busy,
}: {
  doctor: DoctorResult;
  scope: string;
  t: Translate;
  close: () => void;
  retry: () => void;
  busy: boolean;
}) {
  const pass = doctor.checks.filter((item) => item.ok).length;
  return (
    <Modal size="formDialog" title={t('ovDoctorResults')} t={t} onClose={close} busy={busy}>
      <div className={css.ovDoctorChecks} role={doctor.ok ? 'status' : 'alert'}>
        <strong>{t(doctor.ok ? 'ovDoctorPassed' : 'ovDoctorFailed')}</strong>
        <span>
          {t('savedConfigScope')} · {scope}
        </span>
        <span>{t('checkCounts', { pass, fail: doctor.checks.length - pass })}</span>
        {doctor.checks.map((item, index) => (
          <div className={css.ovDoctorCheck} key={item.id + index}>
            <span>
              {t('ovCheck_' + item.id) === 'ovCheck_' + item.id ? item.id : t('ovCheck_' + item.id)}
              {item.model && <small className={css.ovCheckModel}>{item.model}</small>}
            </span>
            <span className={css.ovCheckResult}>
              <span className={item.ok ? css.ovCheckPassed : css.ovCheckFailed}>
                {t(item.ok ? 'ovPassed' : 'ovCheckFailed')}
              </span>
              {!item.ok && (
                <Button disabled={busy} tooltip={t('retryChecks')} size="sm" onClick={retry}>
                  {t('retryChecks')}
                </Button>
              )}
              {!item.ok && item.code && <small className={css.ovCheckError}>{t(item.code)}</small>}
            </span>
          </div>
        ))}
      </div>
    </Modal>
  );
}
