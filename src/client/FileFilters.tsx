import { TreeFilters } from './TreeFilters';
import * as React from 'react';
import { documentSorts } from '../shared/documentNames';
import { Button } from './Controls';
import { Select } from './Select';
import type { Translate } from './locale';
import css from './files.module.css';

export function FileFilters({
  query,
  setQuery,
  ext,
  setExt,
  type,
  setType,
  sort,
  setSort,
  extensions,
  initiallyOpen,
  t,
  children,
}: React.PropsWithChildren<{
  query: string;
  setQuery: (value: string) => void;
  ext: string;
  setExt: (value: string) => void;
  type: string;
  setType: (value: string) => void;
  sort: (typeof documentSorts)[number];
  setSort: (value: (typeof documentSorts)[number]) => void;
  extensions: string[];
  initiallyOpen: boolean;
  t: Translate;
}>) {
  const id = React.useId();
  return (
    <TreeFilters
      title={t('deskFileTree')}
      searchLabel={t('searchFiles')}
      t={t}
      query={query}
      setQuery={setQuery}
      initiallyOpen={initiallyOpen}
      tools={children}
      chips={[
        ...(ext === 'all' ? [] : [{ key: 'ext', label: ext, remove: () => setExt('all') }]),
        ...(type === 'all' ? [] : [{ key: 'type', label: t(type), remove: () => setType('all') }]),
      ]}
      clear={() => {
        setQuery('');
        setExt('all');
        setType('all');
      }}
    >
      <div className={css.filterRow}>
        <label htmlFor={`${id}-ext`}>{t('extension')}:</label>
        <Select
          id={`${id}-ext`}
          label={t('extension')}
          t={t}
          value={ext}
          placeholder={t('all')}
          onChange={setExt}
          options={[
            { value: 'all', label: t('all') },
            ...extensions.map((value) => ({ value, label: value })),
          ]}
        />
      </div>
      <div className={css.filterRow}>
        <label htmlFor={`${id}-type`}>{t('fileType')}:</label>
        <Select
          id={`${id}-type`}
          label={t('fileType')}
          t={t}
          value={type}
          placeholder={t('all')}
          onChange={setType}
          options={['all', 'requirementDoc', 'designDoc', 'reviewDoc', 'otherDoc'].map((value) => ({
            value,
            label: t(value),
          }))}
        />
      </div>
      <div className={css.filterRow} role="group" aria-label={t('sortFiles')}>
        <span>{t('sortFiles')}:</span>
        <div className={css.sortButtons}>
          {documentSorts.map((value) => (
            <Button
              key={value}
              variant="ghost"
              size="sm"
              shape="segment"
              aria-pressed={sort === value}
              onClick={() => setSort(value)}
            >
              {t(value)}
            </Button>
          ))}
        </div>
      </div>
    </TreeFilters>
  );
}
