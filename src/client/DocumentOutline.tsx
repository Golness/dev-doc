import { headingLevels } from '../shared/markdownHeadings';
import { SearchField } from './SearchField';
import { useReadingPanel } from './ReadingPanels';
import { useReaderPreference } from './readerPreference';
import { DefaultsContext } from './DefaultsContext';
import * as React from 'react';
import type { Translate } from './locale';
import { Button } from './Controls';
import { Icon } from './Icon';
import css from './files.module.css';

export interface OutlineState {
  expanded?: boolean;
  query?: string;
  sections?: Set<number>;
}
interface Heading {
  index: number;
  node: HTMLElement | number;
  label: string;
  level: number;
  children: Heading[];
}

// Use live heading elements as jump targets, including duplicate titles.
function headings(root: HTMLElement | string) {
  const rows: Heading[] = [];
  const parents: Heading[] = [];
  let index = 0;
  function append(node: HTMLElement | number, label: string, level: number) {
    if (!label) return;
    while (parents.length && parents[parents.length - 1].level >= level) parents.pop();
    const row: Heading = { index: index++, node, label, level, children: [] };
    (parents.at(-1)?.children ?? rows).push(row);
    parents.push(row);
  }
  if (typeof root === 'string') {
    const lines = root.split('\n');
    headingLevels(lines).forEach((level, i) => {
      if (level) append(i + 1, lines[i].slice(level).trim(), level);
    });
  } else {
    for (const node of root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
      append(node, node.textContent?.trim() ?? '', Number(node.tagName.slice(1)));
    }
  }
  return rows;
}

function Section({
  heading,
  state,
  onHeading,
  t,
  current,
  expandRoot,
  left,
}: {
  heading: Heading;
  state?: OutlineState;
  onHeading: (heading: Heading) => void;
  t: Translate;
  current?: HTMLElement;
  expandRoot?: boolean;
  left: boolean;
}) {
  const [open, setOpen] = React.useState(() => expandRoot || !!state?.sections?.has(heading.index));
  return (
    <li>
      <div className={css.outlineRow}>
        {heading.children.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-expanded={open}
            aria-label={t(open ? 'collapseSection' : 'expandSection') + ' ' + heading.label}
            onClick={() => {
              if (state) {
                const sections = (state.sections ??= new Set());
                if (open) sections.delete(heading.index);
                else sections.add(heading.index);
              }
              setOpen(!open);
            }}
          >
            <Icon kind="chevronRight" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          shape={left ? 'compact' : undefined}
          aria-current={current === heading.node ? 'location' : undefined}
          tooltip={heading.label}
          onClick={() => onHeading(heading)}
        >
          <span>{heading.label}</span>
        </Button>
      </div>
      {open && heading.children.length > 0 && (
        <ul>
          {heading.children.map((child, i) => (
            <Section
              left={left}
              state={state}
              onHeading={onHeading}
              current={current}
              key={i}
              heading={child}
              t={t}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function DocumentOutline({
  root,
  state: providedState,
  onHeading,
  left = false,
  source,
  footer,
  t,
}: {
  state?: OutlineState;
  onHeading?: (index: number) => void;
  left?: boolean;
  source?: { text: string; jump: (line: number) => void };
  footer?: React.ReactNode;
  root: React.RefObject<HTMLDivElement | null>;
  t: Translate;
}) {
  const [localState] = React.useState<OutlineState>({});
  const state = providedState ?? localState;
  const { outlineExpandPx } = React.useContext(DefaultsContext).editor;
  const [current, setCurrent] = React.useState<HTMLElement>();
  const [nodes, setNodes] = React.useState<Heading[]>([]);
  const sourceText = source?.text;
  const sourceMode = sourceText !== undefined;
  const items = React.useMemo(
    () => (sourceText === undefined ? nodes : headings(sourceText)),
    [sourceText, nodes],
  );
  const [canPin, setCanPin] = React.useState(false);
  const [wideOpen, setWideOpen] = React.useState(true);
  const [floating, setFloating] = React.useState(!!state?.expanded);
  const expanded = left && canPin ? wideOpen : floating;
  const setExpanded = left && canPin ? setWideOpen : setFloating;
  const [pinned, setPinned] = useReaderPreference('pinned');
  const [query, setQuery] = React.useState(state?.query ?? '');
  React.useLayoutEffect(() => {
    if (state) {
      state.query = query;
      state.expanded = expanded;
    }
  }, [state, expanded, query]);
  const toggle = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    const el = root.current;
    if (!el) return;
    const reader = sourceMode ? el : el.parentElement?.parentElement;
    const measure = () => {
      const fits =
        (reader?.clientWidth ?? 0) >= (left ? Math.max(720, outlineExpandPx) : outlineExpandPx);
      setCanPin(fits);
      if (left && fits) setFloating(false);
    };
    measure();
    const size = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    if (reader) size?.observe(reader);
    if (sourceMode) return () => size?.disconnect();
    let frame = 0;
    let nodes: HTMLElement[] = [];
    const track = () => {
      const top = el.parentElement?.getBoundingClientRect().top ?? 0;
      let lo = 0,
        hi = nodes.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (nodes[mid].getBoundingClientRect().top <= top + 32) lo = mid + 1;
        else hi = mid;
      }
      setCurrent(nodes[Math.max(0, lo - 1)]);
    };
    const parent = el.parentElement;
    parent?.addEventListener('scroll', track, { passive: true });
    const update = () => {
      nodes = Array.from(el.querySelectorAll('h1,h2,h3,h4,h5,h6'));
      track();
      frame = 0;
      setNodes(headings(el));
    };
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(update);
    });
    observer.observe(el, { subtree: true, childList: true, characterData: true });
    update();
    return () => {
      parent?.removeEventListener('scroll', track);
      observer.disconnect();
      size?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [root, outlineExpandPx, left, sourceMode]);
  const docked = expanded && (left || pinned) && canPin;
  useReadingPanel(expanded && (!!footer || items.length > 0) && !docked, () => setExpanded(false));
  if (!items.length && !footer) return null;
  function jump(heading: Heading) {
    if (typeof heading.node === 'number') source?.jump(heading.node);
    else if (onHeading) onHeading(heading.index);
    else heading.node.scrollIntoView({ block: 'start', inline: 'nearest' });
    if (left && !docked) {
      setExpanded(false);
      if (!source) toggle.current?.focus({ preventScroll: true });
    }
  }
  const matches: Heading[] = [];
  function collect(tree: Heading[]) {
    for (const item of tree) {
      if (item.label.toLowerCase().includes(query.toLowerCase()))
        matches.push({ ...item, children: [] });
      collect(item.children);
    }
  }
  if (query) collect(items);
  return (
    <nav
      className={css.outline}
      aria-label={t('outline')}
      data-expanded={expanded}
      data-pinned={docked}
      data-left={left}
      data-split={!!footer}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && expanded && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          setExpanded(false);
          toggle.current?.focus();
        }
      }}
    >
      <div className={css.outlineTools}>
        <Button
          size="sm"
          variant="ghost"
          ref={toggle}
          aria-label={t(expanded ? 'hideOutline' : 'showOutline')}
          aria-expanded={!!expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon kind="list" size={16} />
          {t('outline')}
        </Button>
        {!left && expanded && canPin && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            aria-pressed={pinned}
            aria-label={t('deskPinOutline')}
            onClick={setPinned}
          >
            <Icon kind="pin" size={14} />
          </Button>
        )}
      </div>
      {expanded && (
        <SearchField
          inline
          value={query}
          onChange={setQuery}
          label={t('deskSearchHeading')}
          clearLabel={t('clearSearch')}
        />
      )}
      {expanded && (
        <ul key={query}>
          {query && !matches.length && <li role="status">{t('noOptions')}</li>}
          {(query ? matches : items).map((heading, i) => (
            <Section
              state={state}
              left={left}
              expandRoot={left && heading.level === 1}
              onHeading={jump}
              current={current}
              key={i}
              heading={heading}
              t={t}
            />
          ))}
        </ul>
      )}
      {expanded && footer}
    </nav>
  );
}
