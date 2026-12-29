import * as React from 'react';
import { Skeleton, StateGuide } from './StateGuide';
import { Button } from './Controls';
import type { Translate } from './locale';

type Props = { t: Translate } & (
  | { error?: undefined }
  | { error: string; onRetry: () => void; onClose?: () => void; closeLabel?: string }
);

export function ReadStateGuide(props: Props) {
  const { t } = props;
  if (props.error === undefined) return <Skeleton layout="document" label={t('loading')} />;
  return (
    <StateGuide kind="error" title={t('readFailed')} message={props.error}>
      <Button onClick={props.onRetry}>{t('refresh')}</Button>
      {props.onClose && <Button onClick={props.onClose}>{props.closeLabel ?? t('close')}</Button>}
    </StateGuide>
  );
}
