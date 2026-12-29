import * as React from 'react';
import { Icon } from './Icon';
import css from './tabs.module.css';

export interface TabItem {
  id: string;
  label: string;
  detail: string;
  tag?: string;
  status?: string;
  pinned?: boolean;
  changed?: boolean;
}

/** Selection, lifetime and order are owned by the caller. Dragging never transfers paths. */
export function TabStrip({
  items,
  compact,
  current,
  disabled,
  label,
  closeLabel,
  pinLabel,
  onSelect,
  onClose,
  onPin,
  onMove,
}: {
  items: readonly TabItem[];
  compact?: boolean;
  current?: string;
  disabled?: boolean;
  label: string;
  closeLabel: string;
  pinLabel?: (pinned: boolean) => string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onPin?: (id: string) => void;
  onMove?: (from: string, to: string) => void;
}) {
  const list = React.useRef<HTMLDivElement>(null);
  const drag = React.useRef<string>(undefined);
  React.useLayoutEffect(() => {
    list.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  if (!items.length) return null;
  return (
    <div
      ref={list}
      className={css.strip}
      data-collapse={compact}
      role="group"
      aria-label={label}
      onWheel={(event) => {
        const node = event.currentTarget;
        if (event.ctrlKey || event.deltaX || node.scrollWidth <= node.clientWidth) return;
        node.scrollLeft += event.deltaY;
      }}
    >
      {items.map((item) => {
        const pin = pinLabel?.(!!item.pinned);
        return (
          <div
            className={css.tab}
            key={item.id}
            data-active={current === item.id}
            draggable={!!onMove && !disabled}
            onDragStart={() => {
              drag.current = item.id;
            }}
            onDragOver={(event) => {
              if (drag.current) event.preventDefault();
            }}
            onDragEnd={() => {
              drag.current = undefined;
            }}
            onDrop={(event) => {
              if (!disabled && drag.current) {
                event.preventDefault();
                onMove?.(drag.current, item.id);
              }
              drag.current = undefined;
            }}
            onAuxClick={(event) => {
              if (!disabled && event.button === 1) {
                event.preventDefault();
                onClose(item.id);
              }
            }}
          >
            <button
              type="button"
              disabled={disabled}
              className={css.main}
              data-devdoc-tip={item.detail}
              aria-current={current === item.id ? 'page' : undefined}
              onClick={() => onSelect(item.id)}
              onKeyDown={(event) => {
                if (event.key === 'Delete') {
                  event.preventDefault();
                  onClose(item.id);
                }
                if (!event.altKey || !onMove || !['ArrowLeft', 'ArrowRight'].includes(event.key))
                  return;
                const to = items[items.indexOf(item) + (event.key === 'ArrowLeft' ? -1 : 1)];
                if (to) {
                  event.preventDefault();
                  onMove(item.id, to.id);
                }
              }}
            >
              {item.tag && <span className={css.tag}>{item.tag}</span>}
              <span className={css.text}>{item.label}</span>
              {item.status && (
                <span className={css.tag} data-devdoc-tip={item.status}>
                  {item.status}
                </span>
              )}
              {item.changed && <span className={css.dot}>●</span>}
            </button>
            {onPin && pin && (
              <button
                type="button"
                className={css.action}
                aria-label={pin + ' ' + item.label}
                data-devdoc-tip={pin}
                disabled={disabled}
                aria-pressed={!!item.pinned}
                onClick={() => onPin(item.id)}
              >
                <Icon kind="pin" size={14} />
              </button>
            )}
            <button
              type="button"
              className={css.action}
              aria-label={closeLabel + ' ' + item.label}
              disabled={disabled}
              onClick={() => onClose(item.id)}
            >
              <Icon kind="close" size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
