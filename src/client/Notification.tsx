import * as React from 'react';
import { createPortal } from 'react-dom';
import css from './ui.module.css';

import { useNoticeTimer } from './useNoticeTimer';
import { DefaultsContext } from './DefaultsContext';

export interface NotificationNotice {
  tone: 'success' | 'info' | 'warning';
  text: string;
}

/** Only transient outcomes belong here; forms own guidance and actionable failures. */
export function Notification({
  notice,
  onDismiss,
  duration,
  target,
}: {
  notice: NotificationNotice | null;
  onDismiss: (value: null) => void;
  duration?: number;
  target?: HTMLElement | null;
}) {
  const { noticeMs } = React.useContext(DefaultsContext).ui;
  const interaction = useNoticeTimer(
    notice,
    duration ?? (notice?.tone === 'success' ? 2000 : notice?.tone === 'warning' ? 5000 : noticeMs),
    () => onDismiss(null),
  );
  if (!notice) {
    return null;
  }
  return createPortal(
    <div
      {...interaction}
      tabIndex={0}
      className={css.notice}
      role="status"
      data-notification-tone={notice.tone}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className={css.noticeIcon}
      >
        <circle cx="12" cy="12" r="9" />
        {notice.tone === 'success' ? (
          <path d="m7.5 12 3 3 6-6" />
        ) : notice.tone === 'warning' ? (
          <path d="M12 7v6M12 16v1" />
        ) : (
          <path d="M12 11v6M12 7v1" />
        )}
      </svg>
      <span>{notice.text}</span>
    </div>,
    target ?? document.body,
  );
}
