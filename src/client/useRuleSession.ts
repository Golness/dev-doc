import { DeliveryContext, DeliveryDiscovery } from './deliveryContext';
import * as React from 'react';
import { AppError } from '../shared/errors';
import { ovErrors } from '../shared/errors/ov';
import { workspaceErrors } from '../shared/errors/workspace';
import { OpenVikingContext } from './OpenVikingContext';
import { openVikingApi } from './openvikingApi';
import { ruleIndex, type Rule } from '../shared/ruleCatalog';
import { RuleContext, ruleKey, emptyRules, type RuleTarget } from './ruleRuns';
import { parseRulePage, type RulePage } from '../shared/applicableRules';
import type { RuleAction } from '../shared/workspace';
import { request } from './api';
import type { StandardsLocation } from './standardsLinks';
import type { Translate } from './locale';
import { errorText } from './errors';

export function useRuleSession({
  workspaceId,
  directory,
  path,
  expectedProjectPath,
  t,
  send = request,
}: RuleTarget & { t: Translate; send?: typeof request }) {
  const reloadDelivery = React.useContext(DeliveryContext)?.reload;
  const discover = React.useContext(DeliveryDiscovery);
  const readLibrary = React.useContext(OpenVikingContext).standards ?? openVikingApi.standards;
  const { rules, workspace, useRules = emptyRules } = React.useContext(RuleContext);
  const [page, setPage] = React.useState<RulePage>();
  const [busy, setBusy] = React.useState(true);
  const [parsing, setParsing] = React.useState(false);
  const [refresh, setRefresh] = React.useState(false);
  const target = React.useMemo(
    () => ({ workspaceId, directory, path, expectedProjectPath }),
    [workspaceId, directory, path, expectedProjectPath],
  );
  const key = ruleKey(workspace, target);
  const entry = useRules((entries) => entries.get(key));
  const currentEntry = React.useRef(entry);
  currentEntry.current = entry;
  const [error, setError] = React.useState<string | AppError>('');
  const [notice, setNotice] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [selected, setSelected] = React.useState('');
  const [detail, setDetail] = React.useState(false);
  const [modal, setModal] = React.useState<
    'add' | 'review' | 'delete' | 'clear' | 'preview' | 'difference'
  >();
  const [options, setOptions] = React.useState<Rule[]>([]);
  const [library, setLibrary] = React.useState<StandardsLocation>();
  const controller = React.useRef<AbortController>(undefined);
  const rulePath = [
    workspace.replace(/[\\/]+$/, ''),
    expectedProjectPath,
    directory,
    path.replace(/需求文档\.md$/, '适用规范.md'),
  ]
    .filter((part) => part && part !== '.')
    .join('/')
    .replaceAll('/', workspace.includes('\\') ? '\\' : '/');
  const execute = React.useCallback(
    async (action: RuleAction) => {
      controller.current?.abort();
      controller.current = new AbortController();
      const { signal } = controller.current;
      const result = currentEntry.current;
      setError('');
      setNotice('');
      setBusy(true);
      const deciding = action.action === 'adopt' || action.action === 'keep';
      if (!deciding) setModal(undefined);
      try {
        const next = parseRulePage(
          await send(
            {
              operation: 'applicableRules',
              workspaceId,
              directory,
              path,
              expectedProjectPath,
              ...action,
            },
            signal,
          ),
        );
        if (signal.aborted || !next) return;
        if (deciding) setModal(undefined);
        if (!['view', 'read', 'inspect'].includes(action.action)) {
          if (result?.phase === 'done' && !result.warning && (result.difference || result.review))
            rules?.dismiss(key, result);
        }
        if (!['read', 'view', 'inspect'].includes(action.action)) reloadDelivery?.();
        // Editing the selection does not complete a partial review.
        setPage((previous) => {
          const warning = previous?.warning;
          if (
            !next.warning &&
            (warning === 'fallback' || warning === 'limited') &&
            action.action !== 'parse' &&
            action.action !== 'read'
          )
            return {
              ...next,
              warning,
              review: previous?.review,
              diagnostics: previous?.diagnostics,
            };
          return next;
        });
        if (action.action === 'add' || action.action === 'confirm') {
          setQuery('');
          setSelected(action.codes[0]);
          setDetail(true);
        }
        if (action.action === 'remove' || action.action === 'clean' || action.action === 'unmatch')
          setDetail(false);
      } catch (e) {
        if (!signal.aborted)
          setError(
            (deciding || action.action === 'confirm') &&
              e instanceof AppError &&
              (e.code === ovErrors.conflict || e.code === workspaceErrors.fileChanged)
              ? t('rulesStale')
              : e instanceof AppError
                ? e
                : errorText(e, t),
          );
      } finally {
        if (['adopt', 'keep', 'confirm', 'unmatch'].includes(action.action))
          discover?.(workspaceId);
        if (!signal.aborted) setBusy(false);
      }
    },
    [
      workspaceId,
      directory,
      path,
      expectedProjectPath,
      t,
      send,
      reloadDelivery,
      discover,
      workspace,
      rules,
      target,
      key,
    ],
  );
  const observer = React.useRef<AbortController>(undefined);
  const watched = React.useRef<Promise<RulePage | undefined>>(undefined);
  const follow = React.useCallback(
    (pending: Promise<RulePage | undefined>, prior?: string[]) => {
      watched.current = pending;
      observer.current?.abort();
      observer.current = new AbortController();
      const { signal } = observer.current;
      const initial = controller.current;
      setParsing(true);
      setNotice('');
      setError('');
      void pending
        .then(
          (next) => {
            if (signal.aborted || !next) return;
            // A selection edit may have committed after the analysis response was assembled.
            // Background reuse returns only the selection. Fetch evidence from this page.
            if (
              initial !== controller.current ||
              (next.basis?.run === false &&
                !next.warning &&
                (next.reused || next.verification === 'pending'))
            )
              setRefresh(true);
            else {
              initial?.abort();
              setBusy(false);
              setPage(next);
              if (
                prior &&
                !next.warning &&
                !next.review &&
                !next.difference &&
                prior.length === next.selected.length &&
                next.selected.every((id) => prior.includes(id))
              )
                setNotice(t('ruleUnchanged'));
            }
          },
          (cause) => {
            if (!signal.aborted) setError(cause instanceof AppError ? cause : errorText(cause, t));
          },
        )
        .finally(() => {
          if (!signal.aborted) setParsing(false);
        });
    },
    [t],
  );
  React.useEffect(() => {
    const pending = rules?.pending(workspace, target);
    void execute({ action: 'view' });
    if (pending) follow(pending);
    return () => {
      controller.current?.abort();
      observer.current?.abort();
    };
  }, [execute, follow, rules, workspace, target]);
  // The task tray can retry a failed analysis without remounting this page.
  React.useEffect(() => {
    if (entry?.phase !== 'queued' && entry?.phase !== 'running') return;
    const pending = rules?.pending(workspace, target);
    if (pending && watched.current !== pending) follow(pending);
  }, [entry?.phase, follow, rules, workspace, target]);
  React.useEffect(() => {
    if (!busy && refresh) {
      setRefresh(false);
      void execute({ action: 'view' });
    }
  }, [busy, refresh, execute]);

  // Edits and re-opening the tab can refresh the selection without starting a new analysis.
  const fallback = entry?.phase === 'done' && entry.warning === 'fallback';
  const shared = rules && useRules !== emptyRules;
  const warning =
    page?.warning && page.warning !== 'fallback'
      ? page.warning
      : shared
        ? fallback
          ? 'fallback'
          : null
        : page?.warning;
  const diagnostics =
    entry?.phase === 'done' && entry.warning === warning ? entry.diagnostics : page?.diagnostics;
  const ignore =
    warning === 'fallback'
      ? () => {
          if (fallback) rules?.dismiss(key, entry);
          setPage((previous) =>
            previous?.warning === 'fallback'
              ? {
                  ...previous,
                  warning: null,
                  review: undefined,
                  diagnostics: undefined,
                  basis: previous.basis && { ...previous.basis, run: false, rows: [] },
                }
              : previous,
          );
        }
      : undefined;

  const openPicker = async (
    mode: 'review' | 'add' | 'difference',
    proposed: string[],
    review?: RulePage['review'],
  ) => {
    const snapshot = page?.snapshot;
    const catalog = snapshot?.catalog;
    const index = ruleIndex(snapshot?.files ?? []);
    if (!snapshot) return;
    controller.current?.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    setBusy(true);
    setError('');
    try {
      let source = snapshot;
      if (
        mode === 'add' &&
        (catalog?.deferred?.length || catalog?.active.some((id) => !index.has(id)))
      ) {
        source = await readLibrary(signal);
      }
      if (mode !== 'add' && proposed.some((id) => !index.has(id))) {
        const checked = parseRulePage(
          await send(
            { operation: 'applicableRules', ...target, action: 'inspect', codes: proposed },
            signal,
          ),
        );
        if (!checked.snapshot) throw new Error();
        source = checked.snapshot;
      }
      if (signal.aborted) return;
      if (
        (mode === 'review' && review?.libraryRevision !== source.revision) ||
        (mode === 'difference' && snapshot.revision !== source.revision)
      ) {
        setError(t('rulesStale'));
        return;
      }
      const available = new Set(source.catalog?.active);
      const resolved = ruleIndex(source.files);
      if (mode === 'difference') {
        for (const rule of index.values()) if (!resolved.has(rule.id)) resolved.set(rule.id, rule);
        if (proposed.some((id) => !resolved.has(id))) {
          setError(t('rulesStale'));
          return;
        }
      }
      setOptions(
        [...resolved.values()].filter(
          (rule) =>
            (mode === 'difference' || available.has(rule.id)) &&
            (mode === 'add' || proposed.includes(rule.id)),
        ),
      );
      setModal(mode);
    } catch (error) {
      if (!signal.aborted) setError(errorText(error, t));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  return {
    key,
    workspace,
    target,
    rules,
    entry,
    busy,
    parsing,
    error: typeof error === 'string' ? error : errorText(error, t),
    invalidFile: error instanceof AppError && error.code === workspaceErrors.invalidRuleFile,
    setError,
    notice,
    query,
    setQuery,
    selected,
    setSelected,
    detail,
    setDetail,
    modal,
    setModal,
    options,
    library,
    setLibrary,
    execute,
    follow,
    warning,
    diagnostics,
    ignore,
    page,
    shared,
    openPicker,
    rulePath,
  };
}
