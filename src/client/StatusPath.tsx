import { Icon } from './Icon';
import { displayPath } from './displayPath';
import * as React from 'react';
import { Button } from './Controls';
import { ContextMenu } from './ContextMenu';
import { Notification, type NotificationNotice } from './Notification';
import type { Translate } from './locale';
import css from './ui.module.css';

export function StatusPath({
  root,
  project,
  directory,
  t,
  onOpen,
  disabled,
}: {
  root: string;
  project?: string;
  directory: string;
  t: Translate;
  onOpen: () => void;
  disabled: boolean;
}) {
  const [point, setPoint] = React.useState<{ x: number; y: number }>();
  const anchor = React.useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const relative = [project, directory].filter((part) => part && part !== '.').join('/');
  const absolute = displayPath(root, relative);
  const lifetime = React.useRef(0);
  React.useEffect(
    () => () => {
      lifetime.current++;
    },
    [],
  );
  async function copy(path: string) {
    const generation = lifetime.current;
    setPoint(undefined);
    anchor.current?.focus({ preventScroll: true });
    try {
      await navigator.clipboard.writeText(path);
      if (generation === lifetime.current) setNotice({ tone: 'success', text: t('copiedPath') });
    } catch {
      if (generation === lifetime.current) setNotice({ tone: 'info', text: t('copyFailed') });
    }
  }
  return (
    <>
      <Button
        variant="ghost"
        ref={anchor}
        className={css.location}
        tooltip={absolute}
        aria-label={t('open') + ' · ' + absolute}
        aria-haspopup="menu"
        aria-expanded={!!point}
        aria-disabled={!directory || disabled}
        onClick={() => {
          if (directory && !disabled) onOpen();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          setPoint({ x: event.clientX || rect.left, y: event.clientY || rect.top });
        }}
      >
        <Icon kind="folder" size={14} />
        <span>{absolute}</span>
      </Button>
      {point && anchor.current && (
        <ContextMenu anchor={anchor.current} point={point} onClose={() => setPoint(undefined)}>
          <Button role="menuitem" variant="ghost" onClick={() => void copy(absolute)}>
            {t('deskAbsolute')}
          </Button>
          {relative && (
            <Button role="menuitem" variant="ghost" onClick={() => void copy(relative)}>
              {t('deskRelative')}
            </Button>
          )}
        </ContextMenu>
      )}
      <Notification notice={notice} onDismiss={setNotice} />
    </>
  );
}
