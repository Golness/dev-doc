import * as React from 'react';
import css from './action-bar.module.css';

/** Keep scoped actions outside scrolling content while preserving their reading order. */
export function ActionBar({
  placement = 'section',
  leading,
  children,
}: {
  placement?: 'page' | 'section' | 'row' | 'modal';
  leading?: React.ReactNode;
  children: React.ReactNode;
}) {
  const Tag = placement === 'page' || placement === 'modal' ? 'footer' : 'div';
  return (
    <Tag className={`${css.bar} ${css[placement]}`} data-action-bar={placement}>
      {leading && <div className={css.leading}>{leading}</div>}
      <div className={css.actions}>{children}</div>
    </Tag>
  );
}
