import * as React from 'react';
import { createPortal } from 'react-dom';
import { fileFormat } from '../shared/fileFormats';
import type { Translate } from './locale';
import css from './ui.module.css';

// Render into the enclosing workbench without lifting the document or its changes into navigation.
export const EditorStatusTarget = React.createContext<HTMLElement | null>(null);

export function EditorStatus({
  path,
  storedAt,
  text,
  dirty,
  busy,
  t,
}: {
  path: string;
  storedAt?: number;
  text: string;
  dirty: boolean;
  busy: boolean;
  t: Translate;
}) {
  const target = React.useContext(EditorStatusTarget);
  const { characters, words, lines } = React.useMemo(() => {
    let characters = 0,
      words = 0;
    for (const character of text) {
      characters++;
      if (!/\s/u.test(character)) words++;
    }
    return { characters, words, lines: text ? 1 + (text.match(/\r\n?|\n/g)?.length ?? 0) : 0 };
  }, [text]);
  if (!target) return null;
  const stats = [
    t('statWords', { words }),
    t('statLines', { lines }),
    t('statRead', { minutes: Math.ceil(words / 300) }),
  ].join(' · ');
  const { extension } = fileFormat(path);
  const label = busy
    ? t('statusSaving')
    : dirty
      ? storedAt
        ? t('storedAt', { time: new Date(storedAt).toLocaleTimeString() })
        : t('statusUnsaved')
      : '';
  const count = t('agentCharacters', { count: characters });
  return createPortal(
    <span
      data-devdoc-tip={[path, label, count, stats].filter(Boolean).join(' · ')}
      className={css.stats}
    >
      {label && (
        <span className={css.dirty} aria-label={label}>
          {busy ? '…' : '●'} <span>{label}</span>
        </span>
      )}
      <span>{extension.toUpperCase() || 'TXT'}</span>
      <span>{count}</span>
      <span className={css.readStats}>{stats}</span>
    </span>,
    target,
  );
}
