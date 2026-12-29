import * as React from 'react';
import { Button } from './Controls';
import { Icon } from './Icon';
import { Popover } from './Popover';
import { SearchField } from './SearchField';
import { TreeToolbar } from './TreeToolbar';
import type { Translate } from './locale';
import css from './files.module.css';

export function TreeFilters({
  title,
  searchLabel,
  query,
  setQuery,
  initiallyOpen,
  chips,
  clear,
  tools,
  children,
  t,
}: React.PropsWithChildren<{
  title: string;
  searchLabel: string;
  query: string;
  setQuery: (value: string) => void;
  initiallyOpen?: boolean;
  chips: { key: string; label: string; remove: () => void }[];
  clear: () => void;
  tools: React.ReactNode;
  t: Translate;
}>) {
  const input = React.useRef<HTMLInputElement>(null);
  return (
    <div className={css.filters}>
      <TreeToolbar title={title}>
        <Popover
          label={t('filter')}
          trigger={<Icon kind="filter" size={16} />}
          initiallyOpen={initiallyOpen}
        >
          <div className={css.filterContent}>{children}</div>
        </Popover>
        {tools}
      </TreeToolbar>
      <SearchField
        inputRef={input}
        label={searchLabel}
        value={query}
        onChange={setQuery}
        clearLabel={t('clearFilters')}
        clearable={!!query || chips.length > 0}
        onClear={clear}
      />
      {chips.length > 0 && (
        <div className={css.chips}>
          {chips.map(({ key, label, remove }) => (
            <Button
              key={key}
              size="sm"
              variant="ghost"
              aria-label={t('filterRemove', { name: label })}
              onClick={() => {
                remove();
                input.current?.focus();
              }}
            >
              <span data-devdoc-tip={label}>{label}</span>
              <Icon kind="close" size={14} />
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
