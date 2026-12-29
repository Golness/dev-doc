import * as React from 'react';
import css from './files.module.css';

export function TreeToolbar({ title, children }: React.PropsWithChildren<{ title: string }>) {
  return (
    <div className={css.filterHeader}>
      <strong data-devdoc-tip={title}>{title}</strong>
      <div className={css.treeTools} role="group" aria-label={title}>
        {children}
      </div>
    </div>
  );
}
