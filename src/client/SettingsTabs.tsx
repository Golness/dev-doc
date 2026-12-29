import * as React from 'react';
import { Button } from './Controls';
import type { Translate } from './locale';
import css from './settings.module.css';
const tabs = ['basic', 'openViking', 'yunxiao', 'prompt', 'skillSettings'] as const;
export type SettingsTab = (typeof tabs)[number];
export const SettingsScope = React.createContext<
  | {
      changed: ReadonlySet<SettingsTab>;
      mark: (tab: SettingsTab, dirty: boolean) => void;
      close: () => void;
    }
  | undefined
>(undefined);

export function SettingsTabs({
  id,
  active,
  onChange,
  dirty,
  busy,
  onClose,
  t,
}: {
  id: string;
  active: SettingsTab;
  onChange: (tab: SettingsTab) => void;
  dirty: boolean;
  busy: boolean;
  onClose: () => void;
  t: Translate;
}) {
  const group = React.useContext(SettingsScope);
  const mark = group?.mark;
  React.useLayoutEffect(() => mark?.(active, dirty), [mark, active, dirty]);
  const locked = busy || (!group && dirty);
  const strip = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const current = strip.current?.querySelector<HTMLElement>('[aria-selected=true]');
    if (current?.getClientRects().length)
      current.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active, group]);
  function select(tab: SettingsTab) {
    if (!locked && tab !== active) onChange(tab);
  }
  return (
    <div className={css.tabs}>
      <div ref={strip} className={css.tabList} role="tablist" aria-label={t('settings')}>
        {tabs.map((tab, index) => (
          <button
            key={tab}
            type="button"
            role="tab"
            id={id + '-tab-' + tab}
            aria-selected={active === tab}
            data-devdoc-tip={
              (group?.changed.has(tab) ?? (tab === active && dirty))
                ? t('statusUnsaved')
                : undefined
            }
            aria-controls={id + '-body'}
            disabled={locked && tab !== active}
            tabIndex={active === tab ? 0 : -1}
            autoFocus={active === tab}
            onClick={() => select(tab)}
            onKeyDown={(event) => {
              if (!locked && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
                event.preventDefault();
                select(
                  tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length],
                );
              }
            }}
          >
            {t(tab === 'openViking' ? 'ovTitle' : tab)}
            {(group?.changed.has(tab) ?? (tab === active && dirty)) && (
              <span aria-hidden="true" className={css.mark}>
                {' '}
                •
              </span>
            )}
          </button>
        ))}
      </div>
      <Button size="sm" variant="ghost" disabled={busy} onClick={group?.close ?? onClose}>
        {t('close')}
      </Button>
    </div>
  );
}
