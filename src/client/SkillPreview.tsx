import * as React from 'react';
import { Skeleton } from './StateGuide';
import { Modal } from './Modal';
import { Button } from './Controls';
import { errorText } from './errors';
import type { Translate } from './locale';
import css from './settings.module.css';

export function SkillPreview({
  name,
  t,
  close,
  read,
}: {
  name: string;
  t: Translate;
  close: () => void;
  read: (name: string, signal: AbortSignal) => Promise<string>;
}) {
  const [content, setContent] = React.useState<string>();
  const [error, setError] = React.useState('');
  const [revision, retry] = React.useReducer((v: number) => v + 1, 0);
  const [full, toggle] = React.useState(false);
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setContent(undefined);
    setError('');
    void read(name, signal).then(
      (value) => {
        if (!signal.aborted) setContent(value);
      },
      (cause) => {
        if (!signal.aborted) setError(errorText(cause, t));
      },
    );
    return () => controller.abort();
  }, [name, read, t, revision]);
  return (
    <Modal
      title={name}
      size={full ? 'full' : 'large'}
      t={t}
      onClose={close}
      footer={
        <>
          <Button onClick={() => toggle(!full)}>{t(full ? 'skillRestore' : 'skillExpand')}</Button>
          <Button onClick={close}>{t('close')}</Button>
        </>
      }
    >
      {error ? (
        <div role="alert">
          {error}
          <Button onClick={retry}>{t('refresh')}</Button>
        </div>
      ) : content === undefined ? (
        <Skeleton layout="document" label={t('loading')} />
      ) : content ? (
        <pre className={css.skillContent} tabIndex={0}>
          {content}
        </pre>
      ) : (
        <p role="status">{t('emptySkill')}</p>
      )}
    </Modal>
  );
}
