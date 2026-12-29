import * as React from 'react';
import { Button } from './Controls';
import { Icon } from './Icon';
import { Notification, type NotificationNotice } from './Notification';
import type { Translate } from './locale';

export function CopyButton({
  value,
  label,
  t,
  compact,
}: {
  value: string;
  label: string;
  t: Translate;
  compact?: boolean;
}) {
  const ref = React.useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const pending = React.useRef(0);
  React.useEffect(
    () => () => {
      pending.current++;
    },
    [value],
  );
  async function copy() {
    const stamp = ++pending.current;
    try {
      await navigator.clipboard.writeText(value);
      if (stamp === pending.current) setNotice({ tone: 'success', text: t('deskCopied') });
    } catch {
      if (stamp === pending.current) setNotice({ tone: 'info', text: t('copyFailed') });
    }
  }
  return (
    <>
      <Button
        ref={ref}
        iconOnly={compact}
        tooltip={label}
        aria-label={label}
        size="sm"
        variant="ghost"
        onClick={() => void copy()}
      >
        <Icon kind="copy" size={16} />
        {!compact && label}
      </Button>
      <Notification target={ref.current?.closest('dialog')} notice={notice} onDismiss={setNotice} />
    </>
  );
}
