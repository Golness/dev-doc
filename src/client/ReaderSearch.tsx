import { SearchField } from './SearchField';
import * as React from 'react';
import { TextMatches, ranges } from './TextMatches';
import { Button, Input } from './Controls';
import type { Translate } from './locale';
import css from './files.module.css';
export function ReaderSearch({
  root,
  input,
  t,
  replace,
  close,
}: {
  root: HTMLElement;
  input: React.RefObject<HTMLInputElement | null>;
  t: Translate;
  replace?: (match: Range, text: string) => void;
  close: () => void;
}) {
  const [term, search] = React.useState('');
  const [value, change] = React.useState('');
  const [index, select] = React.useState(0);
  const [revision, bump] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    const observer = new MutationObserver(() => bump());
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [root]);
  const matches = React.useMemo(() => ranges(root, term), [root, term, revision]);
  const count = matches.length;
  return (
    <aside
      className={css.readerSearch}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
        if (event.key === 'Enter' && count && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          select((index + count + (event.shiftKey ? -1 : 1)) % count);
        }
      }}
    >
      <SearchField
        inline
        inputRef={input}
        autoFocus
        value={term}
        onChange={(value) => {
          search(value);
          select(0);
        }}
        label={t('codeFind')}
        clearLabel={t('clearSearch')}
      />
      <Button size="sm" onClick={close}>
        {t('close')}
      </Button>
      {replace && (
        <>
          <Input
            aria-label={t('codeReplace')}
            placeholder={t('codeReplace')}
            value={value}
            onChange={(e) => change(e.target.value)}
          />
          <Button
            size="sm"
            disabled={!count}
            onClick={() => {
              input.current?.focus();
              const match = matches[Math.min(index, matches.length - 1)];
              if (match) replace(match, value);
            }}
          >
            {t('codeReplace')}
          </Button>
        </>
      )}
      <TextMatches root={root} term={term} index={index} select={select} t={t} matches={matches} />
      {term && !count && <span role="status">{t('noOptions')}</span>}
    </aside>
  );
}
