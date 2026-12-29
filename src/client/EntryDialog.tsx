import { protectedEntry, type EntryIntent } from './entryPolicy';
import * as React from 'react';
import type { EntryChange } from '../shared/workspace';
import type { Api } from './api';
import type { Translate } from './locale';
import { errorText } from './errors';
import { Modal } from './Modal';
import { Button, Input } from './Controls';
import css from './files.module.css';

export function EntryDialog({
  intent,
  api,
  t,
  workspaceId,
  project,
  directory,
  root,
  onCancel,
  onComplete,
  blocked,
}: {
  intent: EntryIntent;
  api: Api;
  t: Translate;
  workspaceId: string;
  project: string;
  directory: string;
  root: string;
  onCancel: () => void;
  onComplete: (from: string, to: string, folder: boolean) => void;
  blocked: boolean;
}) {
  const id = React.useId();
  const { kind, path, folder } = intent;
  const creating = kind === 'entryCreateFile' || kind === 'entryCreateFolder';
  const deleting = kind === 'entryDelete';
  const [name, setName] = React.useState(
    kind === 'entryRename' ? (path.split('/').at(-1) ?? '') : '',
  );
  const [baseline, setBaseline] = React.useState<string>();
  const [error, setError] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const owner = React.useRef<AbortController>(undefined);
  const needsRead = !creating && !folder;
  React.useEffect(() => {
    const controller = new AbortController();
    owner.current = controller;
    if (needsRead)
      void api
        .file(workspaceId, directory, path, controller.signal, project)
        .then((result) => {
          if (!controller.signal.aborted) setBaseline(result.text);
        })
        .catch((cause) => {
          if (!controller.signal.aborted) setError(errorText(cause, t));
        });
    return () => controller.abort();
  }, [api, workspaceId, directory, path, project, needsRead, t]);
  const dest = creating ? [path, name].filter(Boolean).join('/') : path;
  const busy = saving || (needsRead && baseline === undefined && !error);
  const submit = async () => {
    const signal = owner.current?.signal;
    if (!signal || signal.aborted || saving || blocked || !api.changeEntry) return;
    if (!deleting && protectedEntry(name)) {
      setError(t('entryInvalid'));
      return;
    }
    let change: EntryChange;
    if (creating) change = { action: kind === 'entryCreateFolder' ? 'createFolder' : 'createFile' };
    else if (folder)
      change = deleting ? { action: 'deleteFolder' } : { action: 'renameFolder', name };
    else if (baseline !== undefined)
      change = deleting
        ? { action: 'deleteFile', expected: baseline }
        : { action: 'renameFile', name, expected: baseline };
    else return;
    setSaving(true);
    setError('');
    try {
      await api.changeEntry(
        {
          operation: 'changeEntry',
          workspaceId,
          expectedProjectPath: project,
          directory,
          path: dest,
          change,
        },
        signal,
      );
      if (!signal.aborted)
        onComplete(
          creating ? '' : path,
          deleting ? '' : creating ? dest : path.slice(0, path.lastIndexOf('/') + 1) + name,
          folder,
        );
    } catch (cause) {
      if (!signal.aborted) {
        setError(errorText(cause, t));
        setSaving(false);
      }
    }
  };
  return (
    <Modal
      size={deleting ? 'compact' : 'default'}
      title={t(kind)}
      t={t}
      busy={saving}
      onClose={onCancel}
      footer={
        <>
          <Button disabled={saving} data-initial-focus={deleting || undefined} onClick={onCancel}>
            {t('cancel')}
          </Button>
          <Button
            variant={deleting ? 'outline' : 'primary'}
            type="submit"
            form={id}
            disabled={busy || blocked || !api.changeEntry || (needsRead && baseline === undefined)}
            tone={deleting ? 'danger' : 'neutral'}
          >
            {t(saving ? 'entrySaving' : kind)}
          </Button>
        </>
      }
    >
      <form
        id={id}
        className={css.entryForm}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <code>{[root, project, directory, dest].filter((s) => s && s !== '.').join('/')}</code>
        {deleting ? (
          <p>{t('entryConfirm')}</p>
        ) : (
          <>
            <label htmlFor={id + '-name'}>{t('entryName')}</label>
            <Input
              data-initial-focus
              id={id + '-name'}
              value={name}
              disabled={saving}
              onChange={(e) => setName(e.target.value)}
            />
          </>
        )}
        {(blocked || error || !api.changeEntry) && (
          <div role="alert">{blocked ? t('entryProtected') : error || t('entryUnsupported')}</div>
        )}
      </form>
    </Modal>
  );
}
