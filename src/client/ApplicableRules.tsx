import { RuleFilters, groupLabel, useRuleFilters } from './RuleFilters';
import { useTreeScroll } from './useTreeScroll';
import { literalMatches } from './literalSearch';
import { ActionBar } from './ActionBar';
import { PaneDivider } from './PaneDivider';
import { AgentRunStatus } from './AgentRunStatus';
import { ruleProgressLabels } from './writingProgress';
import { ResolutionBasis } from './ResolutionBasis';
import { RuleChanges, RuleListPreview } from './RuleDialogs';
import type { RulePage } from '../shared/applicableRules';
import { ruleAnalysisFailed, ruleSummary } from './ruleDiagnostics';

import { RuleLanding } from './RuleLanding';
import * as React from 'react';
import { useRuleSession } from './useRuleSession';
import { RuleContext } from './ruleRuns';
import { ruleIndex, ruleState } from '../shared/ruleCatalog';
import type { RuleCommand } from '../shared/workspace';
import type { request } from './api';
import { Button, Checkbox, DisclosureSummary } from './Controls';
import { Icon } from './Icon';
import { usePreviewTheme } from './usePreviewTheme';
import { RuleDetail } from './RuleDetail';
import { DeliveryContext } from './deliveryContext';
import { Modal } from './Modal';
import type { StandardsLocation } from './standardsLinks';
import { matches } from './ruleSearch';
import { RulePicker } from './RulePicker';
import type { Translate } from './locale';
import css from './rules.module.css';

type Props = Pick<RuleCommand, 'workspaceId' | 'directory' | 'path' | 'expectedProjectPath'> & {
  t: Translate;
  renderLibrary: (initial: StandardsLocation, close: () => void) => React.ReactElement;
  send?: typeof request;
  onDocument: () => void;
  onSettings: () => void;
  onOpenDirectory?: () => void;
};
function highlight(text: string, query: string) {
  const match = literalMatches(text, query).next().value;
  if (!match) return text;
  const [start, end] = match;
  return (
    <>
      {text.slice(0, start)}
      <mark>{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
}

export function ApplicableRules({
  workspaceId,
  directory,
  path,
  expectedProjectPath,
  t,
  renderLibrary,
  send,
  onDocument,
  onSettings,
  onOpenDirectory,
}: Props) {
  const { root, dark } = usePreviewTheme();
  const {
    key,
    workspace,
    target,
    rules,
    entry,
    busy,
    parsing,
    error,
    invalidFile,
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
  } = useRuleSession({ workspaceId, directory, path, expectedProjectPath, t, send });
  const snapshot = page?.snapshot;
  const reviewState = React.useContext(DeliveryContext)?.page?.state.runs[0]?.review;
  const [omitted, setOmitted] = React.useState<string[]>([]);
  const [listWidth, setListWidth] = React.useState(240);
  const listId = React.useId();
  const basisId = React.useId();
  const [expandedBasis, setExpandedBasis] = React.useState<string>();
  const removable =
    reviewState &&
    reviewState.rounds === 5 &&
    !reviewState.partial &&
    reviewState.rulesRevision === page?.basis?.revision &&
    !page.warning
      ? (reviewState.coverage?.excluded.filter((code) => page.selected.includes(code)) ?? [])
      : [];
  const clearing = removable.filter((code) => !omitted.includes(code));
  const catalog = snapshot?.catalog;
  const index = React.useMemo(() => ruleIndex(snapshot?.files ?? []), [snapshot]);
  const ids = page?.selected ?? [];
  const status = (id: string) => ruleState(id, catalog);
  const valid = ids.filter((id) => status(id) === 'active');
  const invalid = ids.filter((id) => status(id) === 'invalid');
  const groups = new Map<string, string[]>();
  const search = query.toLowerCase().trim();
  const filters = useRuleFilters(key, page, index);
  const listRef = useTreeScroll(!!search, !ids.length);
  const [collapsed, setCollapsed] = React.useState(new Set<string>());
  const [searchFolds, setSearchFolds] = React.useState(new Set<string>());
  const folds = search ? searchFolds : collapsed;
  const setFolds = search ? setSearchFolds : setCollapsed;
  for (const id of ids) {
    if (!filters.includes(id)) continue;
    const rule = index.get(id);
    if (!id.toLowerCase().includes(search) && !matches(rule, search)) continue;
    const group = rule?.group ?? '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)?.push(id);
  }
  const visible = [...groups.values()].flat();
  const current = ids.includes(selected) ? selected : visible[0];
  const expanded = [...groups.keys()].some((group) => !folds.has(group));
  const foldLabel = t(expanded ? 'standardsCollapse' : 'standardsExpand');
  const updateList = () => {
    if (current) setSelected(current);
    setDetail(false);
    setSearchFolds(new Set());
  };
  const clearFilters = () => {
    updateList();
    setQuery('');
    filters.set({ mode: 'all' });
  };
  const rule = index.get(current);
  const lastRun =
    entry?.phase === 'done' &&
    entry.libraryRevision === snapshot?.revision &&
    entry.basis?.revision === page?.basis?.revision &&
    entry.basis?.run
      ? entry
      : undefined;
  const evidence = lastRun?.evidence ?? page?.evidence ?? [];
  const hit = evidence.find((e) => e.id === current);
  const badge = (id: string) =>
    status(id) === 'active' ? null : (
      <span className={css.badge}>
        {t(status(id) === 'pending' ? 'rulesPending' : 'rulesInvalid')}
      </span>
    );
  const libraryView = library && renderLibrary(library, () => setLibrary(undefined));
  const progress =
    rules && entry?.phase === 'running' ? (
      <AgentRunStatus
        compact
        embedded
        run={entry.run}
        labels={ruleProgressLabels(t)}
        t={t}
        stop={() => rules.stop(key)}
      />
    ) : rules && entry?.phase === 'queued' ? (
      <div className={css.message}>
        <span role="status">{t('ruleQueued')}</span>
        <Button size="sm" tone="warning" onClick={() => rules.stop(key)}>
          {t('ruleStop')}
        </Button>
      </div>
    ) : null;
  const title = path.replace(/-?需求文档\.md$/, '') || directory;
  const parse = () =>
    rules
      ? follow(rules.start(workspace, target, 'parse'), page?.selected)
      : void execute({ action: 'parse' });
  const difference = lastRun?.difference ?? page?.difference;
  const review =
    warning === 'fallback'
      ? shared
        ? entry?.phase === 'done'
          ? entry.review
          : undefined
        : page?.review
      : (lastRun?.review ?? page?.review);
  const proposed = review ? review.model.filter((id) => !ids.includes(id)) : [];
  const add = () => void openPicker('add', proposed, review);
  const { reviewRequest, displayedRuleKey } = React.useContext(RuleContext);
  // The document can be auto-selected without an explicit path on the tab.
  React.useLayoutEffect(() => {
    if (!displayedRuleKey) return;
    displayedRuleKey.current = key;
    return () => {
      if (displayedRuleKey.current === key) displayedRuleKey.current = undefined;
    };
  }, [displayedRuleKey, key]);
  const handled = React.useRef<typeof reviewRequest>(undefined);
  const openReview = () => {
    if (difference) void openPicker('difference', [...difference.add, ...difference.remove]);
    else if (proposed.length) void openPicker('review', proposed, review);
    else if (!review?.token && !warning && !error) setError(t('rulesStale'));
  };
  // A task can target a different tab. Consume it once, only after its selection has loaded.
  React.useEffect(() => {
    if (
      !reviewRequest ||
      reviewRequest.key !== key ||
      handled.current === reviewRequest ||
      busy ||
      parsing
    )
      return;
    handled.current = reviewRequest;
    reviewRequest.consume();
    setLibrary(undefined);
    openReview();
  }, [reviewRequest, key, busy, parsing, setLibrary, openReview]);
  const reviewAction = (count: number) => (
    <Button
      size="sm"
      disabled={busy}
      variant="outline"
      tone="business"
      aria-haspopup="dialog"
      onClick={openReview}
    >
      {t('rulesReview', { count })}
      <Icon kind="chevronRight" size={14} />
    </Button>
  );
  const changeButton = difference && !parsing && (
    <div className={css.reviewRow}>
      {reviewAction(difference.add.length + difference.remove.length)}
      <small>
        {t('ruleDiff', { add: difference.add.length, remove: difference.remove.length })}
      </small>
    </div>
  );
  const changeDialog = modal === 'difference' && difference && (
    <RuleChanges
      key={difference.token}
      t={t}
      change={difference}
      index={new Map(options.map((rule) => [rule.id, rule]))}
      evidence={evidence}
      busy={busy}
      error={error}
      close={() => setModal(undefined)}
      decide={(accepted) =>
        void execute(
          accepted.length
            ? { action: 'adopt', token: difference.token, accepted }
            : { action: 'keep', token: difference.token },
        )
      }
    />
  );
  const reviewButton = !difference && (proposed.length > 0 || !!review?.token) && !parsing && (
    <>
      {proposed.length > 0 && reviewAction(proposed.length)}
      {review?.token && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => review.token && void execute({ action: 'keep', token: review.token })}
        >
          {t('ruleKeepSelection')}
        </Button>
      )}
    </>
  );
  const picker = (modal === 'add' || (modal === 'review' && review)) && (
    <RulePicker
      t={t}
      selected={ids}
      rules={options}
      review={modal === 'review'}
      onClose={() => setModal(undefined)}
      onApply={(codes) => {
        if (modal === 'review' && review) {
          void execute({
            action: 'confirm',
            codes,
            revision: review.revision,
            libraryRevision: review.libraryRevision,
          });
        } else if (modal === 'add') void execute({ action: 'add', codes });
      }}
    />
  );
  const basis = lastRun?.basis ?? page?.basis;
  const result = page && {
    ...page,
    warning: warning ?? null,
    diagnostics,
    review,
    difference,
    basis,
  };
  const analysisFailed = !!result && ruleAnalysisFailed(result);
  const openFolder = invalidFile && onOpenDirectory && !directory.startsWith('trace:') && (
    <Button size="sm" onClick={() => onOpenDirectory()}>
      {t('deskOpen')}
    </Button>
  );
  const parseButton = (
    <Button
      size="sm"
      tone={analysisFailed ? 'business' : 'neutral'}
      disabled={busy || parsing}
      onClick={parse}
    >
      <Icon kind="refresh" size={16} />
      {t('rulesParse')}
    </Button>
  );
  const retryInline = warning === 'expired' || warning === 'incomplete' || warning === 'fallback';

  const basisKey = key + basis?.revision;
  const basisExpanded = expandedBasis === basisKey;
  const basisToggle = basis && (
    <Button
      size="sm"
      variant="ghost"
      aria-expanded={basisExpanded}
      aria-controls={basisId}
      onClick={() => setExpandedBasis(basisExpanded ? undefined : basisKey)}
    >
      <span className={css.chevron}>
        <Icon kind="chevronRight" size={14} />
      </span>
      {t('basisTitle')}
    </Button>
  );
  const basisPanel = basis && result && (
    <div id={basisId} hidden={!basisExpanded} className={css.basis}>
      {basisExpanded && (
        <ResolutionBasis
          workspace={workspace}
          onSettings={onSettings}
          basis={basis}
          page={{ ...result, evidence }}
          disabled={busy || parsing}
          onRestore={(id) => void execute({ action: 'add', codes: [id] })}
          t={t}
          onOpen={(path, anchor) => setLibrary({ path, anchor })}
        />
      )}
    </div>
  );
  if (!ids.length)
    return (
      <>
        <div className={css.container} ref={root} hidden={!!library}>
          {progress}
          {notice && (
            <div className={css.message} role="status">
              {notice}
            </div>
          )}
          {basisToggle && warning !== 'noScope' && <div className={css.header}>{basisToggle}</div>}
          {basisPanel}
          <RuleLanding
            title={title}
            t={t}
            page={result}
            onIgnore={ignore}
            busy={busy}
            loading={(!page && busy) || parsing}
            browsing={!parsing}
            error={error}
            onDocument={onDocument}
            onSettings={onSettings}
            onParse={parse}
            onAdd={catalog?.known.length ? add : undefined}
            review={
              openFolder || (warning === 'noScope' && basisToggle) || changeButton || reviewButton
            }
          />
          {changeDialog}
          {picker}
        </div>
        {libraryView}
      </>
    );
  return (
    <>
      <div className={css.container} ref={root} hidden={!!library}>
        {progress}
        <header className={css.header}>
          <ActionBar
            placement="row"
            leading={
              <>
                <h2>{title}</h2>
                <span className={css.total}>{t('rulesLinked', { count: ids.length })}</span>
                <small>{t('rulesActiveCount', { count: valid.length })}</small>
                {warning !== 'noScope' && basisToggle}
              </>
            }
          >
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setModal('preview')}>
              {t('rulesPreview')}
            </Button>
            {(!retryInline || busy || parsing) && parseButton}
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !catalog?.known.length}
              onClick={add}
            >
              <Icon kind="plus" size={16} />
              {t('rulesAdd')}
            </Button>
          </ActionBar>
          <div aria-live="polite">
            {busy || parsing ? (
              <span className={css.updating}>{t(parsing ? 'ruleFinding' : 'rulesBusy')}</span>
            ) : warning && result ? (
              <RuleNotice
                result={result}
                review={
                  <>
                    {retryInline && parseButton}
                    {warning === 'noScope' && basisToggle}
                    {warning === 'unavailable' && (
                      <Button size="sm" onClick={onSettings}>
                        {t('openOvSettings')}
                      </Button>
                    )}
                    {(warning === 'noDocument' || warning === 'limited') && (
                      <Button size="sm" onClick={onDocument}>
                        {t('ruleReturn')}
                      </Button>
                    )}
                    {reviewButton}
                  </>
                }
                key={analysisFailed ? 'failed' : warning}
                failed={analysisFailed}
                t={t}
                onIgnore={ignore}
              />
            ) : changeButton || reviewButton ? (
              changeButton || reviewButton
            ) : page?.verification === 'stale' ? (
              <span className={css.updating}>{t('ruleStale')}</span>
            ) : diagnostics && 'issues' in diagnostics && diagnostics.missingSkill ? (
              <span className={css.updating}>
                {t('promptSkillMissing', { name: diagnostics.missingSkill })}
              </span>
            ) : null}
          </div>
        </header>
        {basisPanel}
        {error && (
          <div role="alert" className={css.message}>
            {error}
            {openFolder}
            <Button onClick={() => void execute({ action: 'view' })}>{t('refresh')}</Button>
          </div>
        )}
        {notice && (
          <div role="status" className={css.message}>
            {notice}
          </div>
        )}
        {!!invalid.length && (
          <div className={css.warning} role="status">
            {t('rulesNotice', { count: invalid.length })}
            <Button
              tone="danger"
              disabled={busy}
              size="sm"
              onClick={() => void execute({ action: 'clean', codes: invalid })}
            >
              {t('rulesPurge')}
            </Button>
          </div>
        )}
        <div
          className={css.split}
          style={{ '--directory-width': listWidth + 'px' } as React.CSSProperties}
          data-detail={detail && !!current}
          data-empty={!current}
        >
          <aside className={css.side} id={listId}>
            <RuleFilters
              t={t}
              filters={filters}
              query={query}
              clear={clearFilters}
              setQuery={(value) => {
                updateList();
                setQuery(value);
              }}
              onChange={(filter) => {
                updateList();
                filters.set(filter);
              }}
              tools={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  disabled={!groups.size}
                  tooltip={foldLabel}
                  aria-label={foldLabel}
                  onClick={() => setFolds(expanded ? new Set(groups.keys()) : new Set())}
                >
                  <Icon kind={expanded ? 'chevronLeft' : 'expand'} size={16} />
                </Button>
              }
            />
            <div className={css.list} ref={listRef}>
              <small role="status">
                {t('rulesVisible', { count: visible.length, total: ids.length })}
              </small>
              {!visible.length && current && (
                <div className={css.emptyList}>
                  <span>{t('rulesNoMatch')}</span>
                  <Button size="sm" onClick={clearFilters}>
                    {t('clearFilters')}
                  </Button>
                </div>
              )}
              {[...groups].map(([group, items]) => (
                <details key={group} open={!folds.has(group)}>
                  <DisclosureSummary
                    onClick={(event) => {
                      event.preventDefault();
                      const next = new Set(folds);
                      if (next.has(group)) next.delete(group);
                      else next.add(group);
                      setFolds(next);
                    }}
                  >
                    {groupLabel(group, t)} · {items.length}
                  </DisclosureSummary>
                  {items.map((id) => (
                    <Button
                      key={id}
                      variant="ghost"
                      shape="row"
                      aria-pressed={id === current}
                      onClick={() => {
                        setSelected(id);
                        setDetail(true);
                        setError('');
                      }}
                    >
                      <span className={css.row}>
                        <span>
                          <code className={css.ruleId}>{highlight(id, search)}</code>
                          {filters.byId.has(id) && <small> {t('ruleRequiredBadge')}</small>}
                          {badge(id)}
                        </span>
                        <span>{highlight(index.get(id)?.title ?? '', search)}</span>
                      </span>
                      {id === current && <Icon kind="check" size={14} />}
                    </Button>
                  ))}
                </details>
              ))}
            </div>
          </aside>
          {current && (
            <PaneDivider
              className={css.divider}
              min={180}
              max={400}
              step={10}
              width={listWidth}
              onChange={setListWidth}
              label={t('resizeRules')}
              controls={listId}
            />
          )}
          <RuleDetail
            displayUnavailable={page?.displayUnavailable}
            current={current}
            rule={rule}
            status={status}
            manual={!!page?.added.includes(current)}
            badge={badge}
            hit={hit}
            basis={basis}
            snapshot={snapshot}
            busy={busy}
            t={t}
            dark={dark}
            filtered={!!current && !visible.includes(current)}
            clear={clearFilters}
            back={() => setDetail(false)}
            remove={() => setModal('delete')}
            setLibrary={setLibrary}
            setError={setError}
          />
        </div>
        {removable.length > 0 && (
          <div className={css.footer}>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || parsing}
              onClick={() => {
                setOmitted([]);
                setModal('clear');
              }}
            >
              {t('ruleClear')} · {removable.length}
            </Button>
          </div>
        )}
        {picker}
        {changeDialog}
        {modal === 'clear' && removable.length > 0 && snapshot && reviewState && (
          <Modal
            t={t}
            title={t('ruleClear')}
            size="compact"
            busy={busy}
            showCancel
            onClose={() => setModal(undefined)}
            footer={
              <Button
                tone="danger"
                disabled={busy || parsing || !clearing.length}
                onClick={() =>
                  void execute({
                    action: 'unmatch',
                    codes: clearing,
                    revision: reviewState.rulesRevision,
                    libraryRevision: snapshot.revision,
                  })
                }
              >
                {t('ruleClear')} · {clearing.length}
              </Button>
            }
          >
            <p>{t('ruleClearImpact')}</p>
            {removable.map((code) => (
              <p key={code}>
                <label>
                  <Checkbox
                    checked={!omitted.includes(code)}
                    onChange={(e) =>
                      setOmitted(
                        e.currentTarget.checked
                          ? omitted.filter((v) => v !== code)
                          : [...omitted, code],
                      )
                    }
                  />{' '}
                  {code} · {index.get(code)?.title}
                </label>
              </p>
            ))}
          </Modal>
        )}
        {modal === 'delete' && (
          <Modal
            t={t}
            title={t('rulesDelete')}
            size="compact"
            busy={busy}
            showCancel
            onClose={() => setModal(undefined)}
            footer={
              <Button
                disabled={busy}
                tone="danger"
                onClick={() => void execute({ action: 'remove', codes: [current] })}
              >
                {t('rulesConfirm')}
              </Button>
            }
          >
            {t('rulesRemove', { id: current })}
          </Modal>
        )}
        {modal === 'preview' && (
          <RuleListPreview
            t={t}
            valid={valid}
            excluded={ids
              .filter((id) => status(id) !== 'active')
              .map((id) => ({
                id,
                reason: t(
                  status(id) === 'pending'
                    ? 'rulesUnknown'
                    : index.has(id)
                      ? 'rulesRetired'
                      : 'rulesMissing',
                ),
              }))}
            path={rulePath}
            close={() => setModal(undefined)}
          />
        )}
      </div>
      {libraryView}
    </>
  );
}

function RuleNotice({
  review,
  result,
  failed,
  t,
  onIgnore,
}: {
  review: React.ReactNode;
  result: RulePage;
  failed: boolean;
  t: Translate;
  onIgnore?: () => void;
}) {
  const [expanded, setExpanded] = React.useState(failed);
  const id = React.useId();
  if (result.warning === 'expired')
    return (
      <div className={css.reviewRow}>
        <span>{t('rulesStatusexpired')}</span>
        {review}
      </div>
    );
  return (
    <div className={css.review}>
      <div className={css.reviewRow}>
        <Button
          variant="ghost"
          tone={failed ? 'danger' : 'warning'}
          size="sm"
          className={css.reviewToggle}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          <span>
            {t(
              failed && result.warning === 'fallback'
                ? 'ruleProgressFailed'
                : 'rulesStatus' + result.warning,
            )}
          </span>
          <Icon kind="chevronRight" size={14} />
        </Button>
        {review}
        {onIgnore && (
          <Button variant="ghost" size="sm" tooltip={t('rulesIgnoreHelp')} onClick={onIgnore}>
            {t('rulesIgnore')}
          </Button>
        )}
      </div>
      <p id={id} data-details={!!result.diagnostics} hidden={!expanded}>
        {ruleSummary(t, result)}
      </p>
    </div>
  );
}
