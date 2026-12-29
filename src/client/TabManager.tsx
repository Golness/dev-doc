import * as React from 'react';
import type { Translate } from './locale';
import { activateRow, Button } from './Controls';
import { Modal } from './Modal';
import { Icon } from './Icon';
import type { TabItem } from './TabStrip';
import { SearchField } from './SearchField';
import css from './tabs.module.css';

export function TabManager({
  t,
  items,
  current,
  dismiss,
  onSelect,
  onClose,
  onPin,
  disabled,
}: {
  t: Translate;
  items: TabItem[];
  current: string;
  disabled: boolean;
  dismiss: () => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onPin: (id: string) => void;
}) {
  const [query, setQuery] = React.useState('');
  const visible = items.filter((item) =>
    [item.label, item.detail, item.tag, item.status]
      .join(' ')
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  function select(item: TabItem) {
    if (!disabled) {
      dismiss();
      onSelect(item.id);
    }
  }
  return (
    <Modal size="picker" title={t('deskTabs')} t={t} onClose={dismiss}>
      <div
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          const rows = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-tab-choice]'),
          );
          const index = rows.findIndex((row) => row === document.activeElement);
          if (
            event.key === 'Enter' &&
            event.target instanceof window.HTMLInputElement &&
            visible.length
          ) {
            event.preventDefault();
            select(visible[0]);
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
          }
        }}
        className={css.manager}
      >
        <SearchField
          value={query}
          onChange={setQuery}
          label={t('searchOptions')}
          clearLabel={t('clearFilters')}
        />
        <div className={css.rows}>
          {visible.map((item) => (
            <div key={item.id} onClick={activateRow} className={css.choice}>
              <Button
                data-row-action
                data-tab-choice
                variant="ghost"
                shape="row"
                disabled={disabled}
                aria-pressed={current === item.id}
                onClick={() => select(item)}
              >
                <span>
                  {[item.tag, item.label, item.changed ? t('statusUnsaved') : '', item.status]
                    .filter(Boolean)
                    .join(' · ')}
                  <small>{item.detail}</small>
                </span>
              </Button>
              <Button
                iconOnly
                size="sm"
                variant="ghost"
                disabled={disabled}
                aria-pressed={item.pinned}
                onClick={() => onPin(item.id)}
                aria-label={t(item.pinned ? 'deskUnpin' : 'deskPin') + ' ' + item.label}
              >
                <Icon kind="pin" size={16} />
              </Button>
              <Button
                iconOnly
                size="sm"
                variant="ghost"
                disabled={disabled}
                onClick={() => {
                  dismiss();
                  onClose(item.id);
                }}
                aria-label={t('deskClose') + ' ' + item.label}
              >
                <Icon kind="close" size={16} />
              </Button>
            </div>
          ))}
          {!visible.length && <p role="status">{t('noOptions')}</p>}
        </div>
      </div>
    </Modal>
  );
}
