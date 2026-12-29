import * as React from 'react';
import { createPortal } from 'react-dom';
import { Button, DisclosureTrigger } from './Controls';
import { diffChars } from 'diff';
import { decide, mergeText, pending, type Comparison, type Decision } from './textReview';
import type { Translate } from './locale';
import css from './diff.module.css';

export const DiffTarget = React.createContext<HTMLElement | null>(null);
const PAGE_CHANGES = 100;

interface Props {
  comparison: Comparison;
  fileName: string;
  beforeLabel: string;
  afterLabel: string;
  overview?: React.ReactNode;
  onBack: () => void;
  t: Translate;
  review?: {
    help: string;
    blocked?: string;
    onChange: (comparison: Comparison) => void;
    onComplete: (merged: string) => void;
  };
}

/** The caller owns the comparison and decides what to do with the merged text. */
export function TextDiff(props: Props) {
  const target = React.useContext(DiffTarget);
  const page = <ReviewPage {...props} />;
  return target ? createPortal(page, target) : page;
}

function ReviewPage({
  comparison,
  fileName,
  beforeLabel,
  afterLabel,
  t,
  onBack,
  review,
  overview,
}: Props) {
  const { count, parts } = comparison;
  const [onlyChanges, setOnlyChanges] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  const [selectedPage, setPage] = React.useState(0);
  const documentId = React.useId();
  const back = React.useRef<HTMLDivElement>(null);
  const scroll = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    back.current?.querySelector('button')?.focus();
  }, []);
  const choose = (index: number | 'all', decision: Decision) => {
    if (!review || review.blocked) return;
    review.onChange(decide(comparison, index, decision));
  };
  const title = t(review ? 'diffReview' : 'diffCompare');
  const base = t('diffBase');
  const target = t('diffTarget');
  const pages = Math.ceil(count / PAGE_CHANGES);
  const page = Math.min(selectedPage, Math.max(0, pages - 1));
  const first = page * PAGE_CHANGES + 1;
  const last = first + PAGE_CHANGES - 1;
  const cursor = React.useRef(0);
  const go = (value: number) => {
    cursor.current = value * PAGE_CHANGES;
    setFocus(0);
    setPage(value);
    scroll.current?.scrollTo(0, 0);
  };
  const [focus, setFocus] = React.useState(0);
  const [copy, setCopy] = React.useState('');
  const move = (offset: number, unresolved = false) => {
    const indexes = parts.flatMap((part) =>
      'index' in part && (!unresolved || !part.decision) ? [part.index] : [],
    );
    const index =
      offset > 0
        ? (indexes.find((i) => i > cursor.current) ?? indexes[0])
        : (indexes.reverse().find((i) => i < cursor.current) ?? indexes[0]);
    if (!index) return;
    cursor.current = index;
    setFocus(index);
    setPage(Math.floor((index - 1) / PAGE_CHANGES));
    if (index === focus)
      scroll.current?.querySelector<HTMLElement>('[data-active="true"]')?.focus();
  };
  React.useLayoutEffect(() => {
    if (!focus) return;
    const node = scroll.current?.querySelector<HTMLElement>('[data-active="true"]');
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: 'center' });
  }, [focus, page]);
  const copySuggestion = async () => {
    try {
      await navigator.clipboard.writeText(mergeText(decide(comparison, 'all', 'accept')));
      setCopy(t('deskCopied'));
    } catch {
      setCopy(t('copyFailed'));
    }
  };
  const cell = (
    value: string,
    label: string,
    style?: string,
    markEnd?: boolean,
    detail?: React.ReactNode,
  ) => (
    <pre className={style} data-label={label} aria-label={label}>
      {value ? (
        (detail ?? (style ? value.replace(/\r/g, '␍') : value))
      ) : (
        <span>{t('diffEmpty')}</span>
      )}
      {markEnd && value && !value.endsWith('\n') && <small> {t('diffEnd')}</small>}
    </pre>
  );
  return (
    <section
      className={css.page}
      aria-label={title}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          onBack();
        }
      }}
    >
      <header className={css.header}>
        <div className={css.heading}>
          <h2>{title}</h2>
          <span data-devdoc-tip={fileName}>{fileName}</span>
        </div>
        {count > 0 && (
          <span role="status" className={css.count}>
            {t(review ? 'diffProgress' : 'diffCount', { count, pending: pending(comparison) })}
          </span>
        )}
        {review && count > 0 && (
          <div className={css.bulk}>
            <Button disabled={!!review.blocked} onClick={() => choose('all', 'accept')}>
              {t('diffAcceptAll')}
            </Button>
            <Button disabled={!!review.blocked} onClick={() => choose('all', 'reject')}>
              {t('diffRejectAll')}
            </Button>
            <Button
              variant="primary"
              disabled={!!review.blocked || pending(comparison) > 0}
              onClick={() => review.onComplete(mergeText(comparison))}
            >
              {t('reviewFinish')}
            </Button>
          </div>
        )}
        <div ref={back} className={css.back}>
          <Button onClick={onBack}>{t('back')}</Button>
        </div>
      </header>
      <div ref={scroll} className={css.body} tabIndex={0}>
        {review?.blocked && <p role="alert">{review.blocked}</p>}
        {count > 0 && review?.help && <div className={css.help}>{review.help}</div>}
        {count === 0 && (
          <div className={css.identical} role="status">
            <strong>{t('diffSame')}</strong>
          </div>
        )}
        {overview}
        {comparison.whole && <p role="status">{t('diffWhole')}</p>}
        <div className={css.labels}>
          <div>
            <span>{base}</span>
            <strong>{beforeLabel}</strong>
          </div>
          <div>
            <span>{target}</span>
            <strong>{afterLabel}</strong>
          </div>
        </div>
        {count === 0 ? (
          <div className={css.document}>
            <DisclosureTrigger
              expanded={expanded}
              controls={documentId}
              onClick={() => setExpanded(!expanded)}
            >
              {t('diffShow')}
            </DisclosureTrigger>
            <div id={documentId} hidden={!expanded}>
              {expanded && cell(mergeText(comparison), base)}
            </div>
          </div>
        ) : (
          <div className={css.comparison}>
            <div className={css.toolbar}>
              <h3>{t('diffChanges')}</h3>
              <Button size="sm" onClick={() => move(-1)}>
                {t('reviewPrevious')}
              </Button>
              <Button size="sm" onClick={() => move(1)}>
                {t('reviewNext')}
              </Button>
              {review && (
                <>
                  <Button size="sm" disabled={!pending(comparison)} onClick={() => move(1, true)}>
                    {t('reviewPending')}
                  </Button>
                  <Button size="sm" onClick={() => void copySuggestion()}>
                    {t('reviewCopy')}
                  </Button>
                  {copy && <span role="status">{copy}</span>}
                </>
              )}
              {pages > 1 && (
                <div className={css.bulk}>
                  <Button size="sm" disabled={!page} onClick={() => go(page - 1)}>
                    {t('diffPrevious')}
                  </Button>
                  {page + 1} / {pages}
                  <Button size="sm" disabled={page + 1 >= pages} onClick={() => go(page + 1)}>
                    {t('diffNext')}
                  </Button>
                </div>
              )}
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={onlyChanges}
                onClick={() => setOnlyChanges(!onlyChanges)}
              >
                {t('diffOnly')}
              </Button>
            </div>
            {parts.map((part, i) => {
              if ('text' in part) {
                const previous = parts[i - 1];
                const owner = previous && 'index' in previous ? previous.index : 1;
                if (onlyChanges || owner < first || owner > last) return null;
                return (
                  <div key={i} className={css.pair}>
                    {cell(part.text, base)}
                    {cell(part.text, target)}
                  </div>
                );
              }
              const { index, decision, before, after } = part;
              if (index < first || index > last) return null;
              const name = t('diffChange', { index });
              const detail =
                before.length + after.length <= 4096
                  ? diffChars(before, after, { maxEditLength: 256, timeout: 3 })
                  : undefined;
              const highlight = (right: boolean) =>
                detail?.map((part, n) => {
                  if (right ? part.removed : part.added) return null;
                  const text = part.value.replace(/\r/g, '␍');
                  return part.added || part.removed ? <mark key={n}>{text}</mark> : text;
                });
              const markEnd = before.endsWith('\n') !== after.endsWith('\n');
              return (
                <section
                  className={css.change}
                  key={i}
                  tabIndex={-1}
                  data-active={focus === index}
                  onFocus={() => {
                    cursor.current = index;
                    if (focus !== index) setFocus(0);
                  }}
                  aria-label={name}
                >
                  <div className={css.actions}>
                    <strong>{name}</strong>
                    {review && (
                      <>
                        <Button
                          size="sm"
                          aria-pressed={decision === 'accept'}
                          disabled={!!review.blocked}
                          onClick={() => choose(index, 'accept')}
                        >
                          {t('diffAccept')}
                        </Button>
                        <Button
                          size="sm"
                          aria-pressed={decision === 'reject'}
                          disabled={!!review.blocked}
                          onClick={() => choose(index, 'reject')}
                        >
                          {t('diffReject')}
                        </Button>
                        {decision && (
                          <span>{t(decision === 'accept' ? 'diffAccepted' : 'diffRejected')}</span>
                        )}
                      </>
                    )}
                  </div>
                  <div className={css.pair}>
                    {cell(before, base, css.before, markEnd, highlight(false))}
                    {cell(after, target, css.after, markEnd, highlight(true))}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
