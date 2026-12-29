import { useDirectoryChooser } from './DirectoryChooser';
import type { ListDirectories } from './directoryBrowser';
import { MAX_WORKSPACE_FIELD_BYTES } from '../shared/protocol';
import * as React from 'react';
import { useId } from 'react';
import { Modal } from './Modal';
import { Button, Input } from './Controls';
import type { Translate } from './locale';
import css from './modal.module.css';

/** Path editing presentation; the workspace owner retains request and snapshot state. */
export function ProjectPathForm({
  root,
  list,
  value,
  error,
  busy,
  locked,
  t,
  onChange,
  onClose,
  onSave,
}: {
  root?: string;
  list?: ListDirectories;
  value: string;
  error: string;
  busy: boolean;
  locked: boolean;
  t: Translate;
  onChange: (value: string) => void;
  onClose: () => void;
  onSave: () => void;
}) {
  const id = useId();
  const hintId = useId();
  const errorId = useId();
  const picker = useDirectoryChooser({ root, list, t, disabled: busy || locked, onChange });
  if (picker.dialog) return picker.dialog;
  return (
    <Modal
      title={t('edit')}
      busy={busy}
      t={t}
      onClose={onClose}
      footer={
        <>
          <Button disabled={busy || locked} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            form={`${id}-path-form`}
            type="submit"
            variant="primary"
            disabled={busy || locked || !value.trim()}
          >
            {t('save')}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-path-form`}
        className={css.form}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !locked && value.trim()) {
            onSave();
          }
        }}
      >
        <label htmlFor={id}>{t('projectPath')}</label>
        <Input
          id={id}
          value={value}
          endAction={picker.button}
          data-initial-focus
          disabled={busy || locked}
          maxLength={MAX_WORKSPACE_FIELD_BYTES}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
          aria-invalid={!!error}
          onChange={(event) => onChange(event.target.value)}
        />
        <p id={hintId}>{t('pathHint')}</p>
        {error && (
          <p id={errorId} role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
