import * as React from 'react';
import { Skeleton } from './StateGuide';
import type { ImportSelection } from '../shared/openviking';
import type { Api } from './api';
import type { Translate } from './locale';
import { Modal } from './Modal';
import { OpenVikingImportAction } from './OpenVikingImportAction';
import { errorText } from './errors';

export function FileIndexDialog({
  selection,
  api,
  t,
  close,
  onConfigure,
}: {
  selection: ImportSelection;
  api: Pick<Api, 'file'>;
  t: Translate;
  close: () => void;
  onConfigure?: () => void;
}) {
  const { workspaceId, expectedProjectPath, directory, path } = selection;
  const [saved, setSaved] = React.useState<string>();
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    const request = new AbortController();
    void api
      .file(workspaceId, directory, path, request.signal, expectedProjectPath)
      .then((result) => {
        if (!request.signal.aborted) setSaved(result.text);
      })
      .catch((cause) => {
        if (!request.signal.aborted) setError(errorText(cause, t));
      });
    return () => request.abort();
  }, [workspaceId, expectedProjectPath, directory, path, api, t]);
  const title = t('ovTitle') + ' · ' + t('entryIndex');
  if (error || saved === undefined)
    return (
      <Modal title={title} t={t} onClose={close}>
        <p>{[expectedProjectPath, directory, path].join('/')}</p>
        {error ? <p role="alert">{error}</p> : <Skeleton layout="summary" label={t('loading')} />}
      </Modal>
    );
  return (
    <OpenVikingImportAction
      selection={selection}
      saved={saved}
      title={title}
      close={close}
      t={t}
      onConfigure={
        onConfigure &&
        (() => {
          close();
          onConfigure();
        })
      }
    />
  );
}
