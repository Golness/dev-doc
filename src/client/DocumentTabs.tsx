import * as React from 'react';
import type { Translate } from './locale';
import { TabStrip } from './TabStrip';
import { Select } from './Select';
import css from './files.module.css';
export function DocumentTabs({
  active,
  visibleFiles,
  draftFor,
  saving,
  select,
  close,
  t,
}: {
  active: string;
  visibleFiles: string[];
  draftFor: (path: string) => boolean;
  saving: boolean;
  select: (path: string) => void;
  close: (path: string) => void;
  t: Translate;
}) {
  const fileId = React.useId();
  return (
    <>
      <div className={css.filePicker}>
        <Select
          id={fileId}
          t={t}
          label={t('files')}
          placeholder={t('files')}
          value={active}
          disabled={saving}
          options={visibleFiles.map((path) => ({
            value: path,
            label: (draftFor(path) ? '● ' : '') + path,
          }))}
          onChange={select}
        />
      </div>
      <div className={css.fileTabs}>
        <TabStrip
          items={visibleFiles.map((path) => ({
            id: path,
            label: path.split('/').at(-1) ?? path,
            detail: path,
            changed: !!draftFor(path),
          }))}
          current={active}
          label={t('files')}
          disabled={saving}
          onSelect={select}
          closeLabel={t('deskClose')}
          onClose={close}
        />
      </div>
    </>
  );
}
