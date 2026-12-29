import * as React from 'react';
import { Icon } from './Icon';
import css from './ui.module.css';
interface RailItem {
  icon: NonNullable<React.ComponentProps<typeof Icon>['kind']>;
  label: string;
  separator?: boolean;
  badge?: { count: number; label: string; run: () => void };
  selected?: boolean;
  bottom?: boolean;
  disabled?: boolean;
  unavailable?: boolean;
  hint?: string;
  menuExpanded?: boolean;
  run: React.MouseEventHandler<HTMLButtonElement>;
}
export function NavigationRail({
  items,
  label,
  disabledHint,
}: {
  items: RailItem[];
  label: string;
  disabledHint: string;
}) {
  return (
    <nav className={css.rail} aria-label={label}>
      {items.map((item) => (
        <div key={item.icon} className={css.railItem} data-bottom={item.bottom}>
          <button
            type="button"
            aria-label={item.label}
            data-separator={item.separator}
            aria-description={item.disabled ? disabledHint : item.hint}
            aria-pressed={item.selected}
            aria-haspopup={item.menuExpanded === undefined ? undefined : 'menu'}
            aria-expanded={item.menuExpanded}
            disabled={item.disabled}
            aria-disabled={item.unavailable}
            data-devdoc-tip={
              item.disabled ? item.label + ' · ' + disabledHint : (item.hint ?? item.label)
            }
            onClick={item.run}
          >
            <Icon kind={item.icon} />
            <span>{item.label}</span>
          </button>
          {item.badge && item.badge.count > 0 && (
            <button
              type="button"
              className={css.railCount}
              aria-label={item.badge.label}
              data-devdoc-tip={item.disabled ? disabledHint : item.badge.label}
              disabled={item.disabled}
              onClick={item.badge.run}
            >
              {item.badge.count > 99 ? '99+' : item.badge.count}
            </button>
          )}
        </div>
      ))}
    </nav>
  );
}
