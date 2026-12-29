import { type RuleProps } from './ruleRuns';
import { defaults } from '../shared/defaults';
import * as React from 'react';
import { createPortal } from 'react-dom';
import { useEffect, useId, useRef, useState } from 'react';
import type { Api } from './api';
import type { Translate } from './locale';
import type { Workspace } from '../shared/workspace';
import { BrandIcon } from './BrandIcon';
import { Panel } from './Panel';
import type { OpenSubagent } from './AgentTaskTray';
import { Button } from './Controls';
import { NavigationLocks } from './navigationLocks';
import type { DocumentDrafts } from './drafts';
import type { ProbeProps } from './probes';
import type { WritingProps } from './writingDrafts';
import css from './ui.module.css';
import controls from './controls.module.css';
import type { useAnchoredSurface } from './useAnchoredSurface';

interface Row {
  workspace: Workspace;
  count?: number;
  failed?: boolean;
}
export interface TriggerProps extends ProbeProps, WritingProps, RuleProps {
  openSubagent?: OpenSubagent;
  drafts?: DocumentDrafts;
  wide: boolean;
  t: Translate;
  api: Api;
  open: () => void;
  useMounted: <T>(selector: (value: string | undefined) => T) => T;
  useSurface: typeof useAnchoredSurface;
}

/** Hover counts are independent reads with bounded concurrency. */
export function Trigger({
  wide,
  t,
  api,
  open,
  openSubagent,
  useMounted,
  useSurface,
  drafts,
  probes,
  useProbe,
  writing,
  useWriting,
  rules,
  useRules,
}: TriggerProps) {
  const mounted = useMounted((value) => value);
  const [ui, setUi] = useState(defaults.ui);
  const [shown, setShown] = useState(false);
  const [floating, setFloating] = useState(false);
  const [locks] = useState(() => new NavigationLocks());
  const floatingPanel = useRef<HTMLElement>(null);
  const [blocked, setBlocked] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLElement>(null);
  const position = useSurface(shown, button, surface, () => setShown(false), {
    align: 'start',
    width: Math.min(ui.surfaceWidthPx, 320),
    ui,
  });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const id = useId();
  const hide = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(false), ui.hoverLeaveMs);
  };
  const show = () => {
    if (floating) return;
    clearTimeout(timer.current);
    setShown(true);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (floating) floatingPanel.current?.querySelector('button')?.focus();
  }, [floating]);
  const close = () => {
    if (locks.isLocked()) {
      setBlocked(true);
      return false;
    }
    setBlocked(false);
    setFloating(false);
    button.current?.focus();
    return true;
  };
  useEffect(() => {
    if (!shown) {
      return;
    }
    const controller = new AbortController();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        clearTimeout(timer.current);
        setShown(false);
      }
    };
    document.addEventListener('keydown', escape);
    setRows([]);
    setStatus('loading');
    void (async () => {
      try {
        const catalog = await api.catalog(mounted, controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        const next = catalog.defaults?.ui ?? defaults.ui;
        setUi(next);
        const results: Row[] = catalog.workspaces.map((workspace) => ({ workspace }));
        setRows(results.slice());
        setStatus(results.length ? '' : 'noWorkspace');
        let cursor = 0;
        await Promise.all(
          Array.from({ length: Math.min(next.previewConcurrency, results.length) }, async () => {
            while (!controller.signal.aborted && cursor < results.length) {
              const index = cursor++;
              const row = results[index];
              try {
                row.count = (
                  await api.inspect(row.workspace.id, controller.signal)
                ).directories.length;
              } catch {
                row.failed = true;
              }
              if (!controller.signal.aborted) {
                setRows(results.map((item) => ({ ...item })));
              }
            }
          }),
        );
      } catch {
        if (!controller.signal.aborted) {
          setStatus('unavailable');
        }
      }
    })();
    return () => {
      controller.abort();
      document.removeEventListener('keydown', escape);
    };
  }, [shown, mounted, api]);
  return (
    <>
      <button
        type="button"
        ref={button}
        className={css.trigger}
        data-collapsed={!wide}
        onMouseEnter={() => {
          if (window.matchMedia('(any-hover: hover)').matches) {
            clearTimeout(timer.current);
            if (!shown) timer.current = setTimeout(show, 400);
          }
        }}
        onMouseLeave={() => {
          if (document.activeElement !== button.current) hide();
        }}
        onFocus={show}
        onBlur={hide}
        aria-label="DevDoc"
        aria-describedby={shown ? id : undefined}
        onClick={() => {
          clearTimeout(timer.current);
          setShown(false);
          if (floating) {
            close();
            return;
          }
          if (!mounted) {
            setFloating(true);
            return;
          }
          open();
        }}
      >
        <BrandIcon size={wide ? 14 : 18} />
        {wide && <span>DevDoc</span>}
      </button>
      {shown &&
        createPortal(
          <aside
            ref={surface}
            id={id}
            role="tooltip"
            className={`${controls.helpSurface} ${css.preview}`}
            style={position}
            onMouseEnter={() => clearTimeout(timer.current)}
            onMouseLeave={hide}
          >
            <strong>DevDoc</strong>
            {status && <p>{t(status)}</p>}
            <dl>
              {rows.map((row) => (
                <div key={row.workspace.id}>
                  <dt>
                    {row.workspace.title}
                    <small>{row.workspace.path}</small>
                  </dt>
                  <dd>
                    {row.failed
                      ? t('unavailable')
                      : row.count === undefined
                        ? '…'
                        : t('count', { count: row.count })}
                  </dd>
                </div>
              ))}
            </dl>
          </aside>,
          document.body,
        )}
      {floating &&
        createPortal(
          <aside
            ref={floatingPanel}
            className={css.floating}
            aria-label="DevDoc"
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' &&
                !event.defaultPrevented &&
                !event.nativeEvent.isComposing &&
                event.target instanceof Node &&
                event.currentTarget.contains(event.target)
              ) {
                event.stopPropagation();
                close();
              }
            }}
          >
            <header>
              <strong>DevDoc</strong>
              {blocked && <span role="alert">{t('standaloneLocked')}</span>}
              <Button variant="ghost" tone="neutral" onClick={close}>
                {t('close')}
              </Button>
            </header>
            <Panel
              api={api}
              openSubagent={
                openSubagent &&
                ((address) => {
                  if (close()) openSubagent(address);
                })
              }
              t={t}
              sessionId=""
              drafts={drafts}
              locks={locks}
              probes={probes}
              useProbe={useProbe}
              writing={writing}
              useWriting={useWriting}
              rules={rules}
              useRules={useRules}
            />
          </aside>,
          document.body,
        )}
    </>
  );
}
