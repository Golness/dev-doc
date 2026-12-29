import * as React from 'react';
import { Skeleton } from './StateGuide';
import type { ListDirectories } from './directoryBrowser';
import type { Translate } from './locale';
import { Button } from './Controls';
import { Icon } from './Icon';
import { Modal } from './Modal';
import css from './modal.module.css';

export function useDirectoryChooser({
  root,
  list,
  disabled,
  onChange,
  t,
}: {
  root?: string;
  list?: ListDirectories;
  disabled: boolean;
  onChange: (relative: string) => void;
  t: Translate;
}) {
  const [open, setOpen] = React.useState(false);
  if (!root || !list) return { button: null, dialog: null };
  return {
    button: (
      <Button
        iconOnly
        variant="ghost"
        size="sm"
        tooltip={t('browseProject')}
        aria-label={t('browseProject')}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Icon kind="folder" size={16} />
      </Button>
    ),
    dialog: open && (
      <DirectoryDialog
        key={root}
        root={root}
        list={list}
        t={t}
        close={() => setOpen(false)}
        select={onChange}
      />
    ),
  };
}

export function DirectoryChooser(props: Parameters<typeof useDirectoryChooser>[0]) {
  const { button, dialog } = useDirectoryChooser(props);
  return (
    <>
      {button}
      {dialog}
    </>
  );
}

function DirectoryDialog({
  root,
  list,
  t,
  close,
  select,
}: {
  root: string;
  list: ListDirectories;
  t: Translate;
  close: () => void;
  select: (relative: string) => void;
}) {
  const [trail, setTrail] = React.useState<{ name: string; path: string }[]>([]);
  const [result, setResult] = React.useState<Awaited<ReturnType<ListDirectories>>>();
  const [failed, setFailed] = React.useState(false);
  const [revision, retry] = React.useReducer((value: number) => value + 1, 0);
  const path = trail.at(-1)?.path ?? root;
  const relative = trail.map((item) => item.name).join('/') || '.';
  const heading = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    setFailed(false);
    heading.current?.focus();
    void list(path, signal)
      .then((value) => {
        if (!signal.aborted) setResult(value);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [path, list, revision]);
  return (
    <Modal
      title={t('browseProject')}
      t={t}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>{t('cancel')}</Button>
          <Button
            variant="primary"
            disabled={!result}
            onClick={() => {
              select(relative);
              close();
            }}
          >
            {t('useDirectory')}
          </Button>
        </>
      }
    >
      <div className={css.optionText} tabIndex={-1} ref={heading} data-initial-focus>
        <strong>{relative}</strong>
        <small>{path}</small>
      </div>
      <div className={css.list}>
        {trail.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setTrail(trail.slice(0, -1))}>
            {t('parentDirectory')}
          </Button>
        )}
        {failed ? (
          <>
            <span role="alert">{t('directoryListFailed')}</span>
            <Button onClick={retry}>{t('refresh')}</Button>
          </>
        ) : !result ? (
          <Skeleton layout="tree" label={t('loading')} />
        ) : (
          <>
            {result.truncated && <small role="status">{t('directoryListPartial')}</small>}
            {!result.children.length && <small>{t('noSubdirectories')}</small>}
            {result.children.map((item) => (
              <Button
                key={item.path}
                className={css.option}
                variant="ghost"
                shape="row"
                onClick={() => setTrail([...trail, item])}
              >
                <span className={css.optionText}>{item.name}</span>
                <Icon kind="folder" size={16} />
              </Button>
            ))}
          </>
        )}
      </div>
    </Modal>
  );
}
