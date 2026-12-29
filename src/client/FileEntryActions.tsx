import * as React from 'react';
import { Button } from './Controls';
import type { Translate } from './locale';
import type { EntryIntent } from './entryPolicy';
import css from './files.module.css';

export function FileEntryActions({
  path,
  folder,
  blocked,
  protectedPath,
  canManage,
  canIndex,
  onOpenDirectory,
  select,
  pin,
  setIndexFile,
  setEntry,
  close,
  t,
}: {
  path: string;
  folder: boolean;
  blocked: boolean;
  protectedPath: boolean;
  canManage: boolean;
  canIndex: boolean;
  onOpenDirectory?: (path?: string) => void;
  select: (path: string) => void;
  pin: (path: string) => void;
  setIndexFile: (path: string) => void;
  setEntry: (intent: EntryIntent) => void;
  close: () => void;
  t: Translate;
}) {
  const open = (kind: EntryIntent['kind']) => {
    close();
    setEntry({
      kind,
      path,
      folder: kind === 'entryCreateFolder' || (kind !== 'entryCreateFile' && folder),
    });
  };
  return (
    <>
      {!folder && (
        <>
          <Button
            role="menuitem"
            variant="ghost"
            onClick={() => {
              close();
              select(path);
            }}
          >
            {t('entryOpen')}
          </Button>
          <Button
            role="menuitem"
            variant="ghost"
            onClick={() => {
              close();
              pin(path);
              select(path);
            }}
          >
            {t('entryPin')}
          </Button>
        </>
      )}
      {onOpenDirectory && (
        <Button
          role="menuitem"
          variant="ghost"
          onClick={() => {
            close();
            onOpenDirectory(path);
          }}
        >
          {t('showEntry')}
        </Button>
      )}
      {!folder && /\.(md|markdown|txt)$/i.test(path) && (
        <Button
          role="menuitem"
          variant="ghost"
          disabled={!canIndex}
          tooltip={!canIndex ? t('ovSaveFirst', { path }) : undefined}
          onClick={() => {
            close();
            setIndexFile(path);
          }}
        >
          {t('ovTitle')}
        </Button>
      )}
      {canManage && (
        <>
          {folder && (
            <>
              <Button
                role="menuitem"
                variant="ghost"
                disabled={protectedPath}
                onClick={() => open('entryCreateFile')}
              >
                {t('entryCreateFile')}
              </Button>
              <Button
                role="menuitem"
                variant="ghost"
                disabled={protectedPath}
                onClick={() => open('entryCreateFolder')}
              >
                {t('entryCreateFolder')}
              </Button>
            </>
          )}
          {blocked && <span className={css.protection}>{t('entryProtected')}</span>}
          <Button
            role="menuitem"
            variant="ghost"
            tooltip={blocked ? t('entryProtected') : undefined}
            disabled={blocked}
            onClick={() => open('entryRename')}
          >
            {t('entryRename')}
          </Button>
          <Button
            role="menuitem"
            variant="ghost"
            tone="danger"
            tooltip={blocked ? t('entryProtected') : undefined}
            disabled={blocked}
            onClick={() => open('entryDelete')}
          >
            {t('entryDelete')}
          </Button>
        </>
      )}
    </>
  );
}
