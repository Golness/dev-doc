import { Skeleton } from './StateGuide';
import { SkillPreview } from './SkillPreview';
import { SettingsFailure } from './SettingsFailure';
import * as React from 'react';
import {
  promptCatalog,
  resolvePromptSkill,
  promptIds,
  parseSkills,
  parseSkillContent,
  parsePromptExecutions,
  type PromptExecutions,
  type PromptId,
  type Prompts,
} from '../shared/prompts';
import type { HostConfig } from '../shared/settings';
import type { DelegationProvider } from '../shared/delegation';
import { useDelegationCatalog } from './useDelegationCatalog';
import type { Workspace } from '../shared/workspace';
import { request, type Api } from './api';
import { SettingsTabs, type SettingsTab } from './SettingsTabs';
import { useNavigationLock } from './NavigationLockContext';
import { CodeEditor, type SourceMemory } from './CodeEditor';
import { usePreviewTheme } from './usePreviewTheme';
import { Button, DisclosureSummary } from './Controls';
import { ActionBar } from './ActionBar';
import { Select } from './Select';
import { Modal } from './Modal';
import { Notification, type NotificationNotice } from './Notification';
import { errorText, isSettingsConflict } from './errors';
import type { Translate } from './locale';
import css from './settings.module.css';

type ExecutionEdit = { mode: 'subagent' } | { mode: 'delegation'; provider?: DelegationProvider };
type ExecutionEdits = Partial<Record<PromptId, ExecutionEdit>>;
export interface PromptDraft {
  original: Prompts;
  edits: Prompts;
  originalExecutions: PromptExecutions;
  executions: ExecutionEdits;
}

export function PromptSettings({
  workspace,
  api,
  t,
  draft,
  onSkill,
  setDraft,
  onChange,
  onClose,
}: {
  workspace: Workspace;
  api: Api;
  t: Translate;
  draft?: PromptDraft;
  onSkill?: (name: string) => void;
  setDraft: (value?: PromptDraft) => void;
  onChange: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const id = React.useId();
  const lock = useNavigationLock();
  const [key, setKey] = React.useState<PromptId>(promptIds[0]);
  const [stale, setStale] = React.useState(false);
  const [base, setBase] = React.useState<HostConfig>();
  const [skills, setSkills] = React.useState<string[]>();
  const [skillError, setSkillError] = React.useState('');
  const [revision, refresh] = React.useReducer((v) => v + 1, 0);
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const [preview, setPreview] = React.useState('');
  const editor = React.useRef<((token: string) => void) | null>(null);
  const { root, dark } = usePreviewTheme();
  const [full, setFull] = React.useState(false);
  const buffers = React.useRef<Partial<Record<PromptId, SourceMemory>>>({});
  const readSkill = React.useCallback(
    async (name: string, signal: AbortSignal) =>
      parseSkillContent(
        await (api.request ?? request)(
          { operation: 'previewPromptSkill', workspaceId: workspace.id, name },
          signal,
        ),
      ),
    [api, workspace.id],
  );
  const [reset, setReset] = React.useState<{
    id: PromptId;
    previous?: PromptDraft;
    binding?: boolean;
  }>();
  const owner = React.useRef<AbortController>(undefined);
  const meta = promptCatalog[key];
  const edits = draft?.edits ?? base?.prompts ?? {};
  const executions: ExecutionEdits = draft?.executions ?? base?.promptExecutions ?? {};
  const execution = executions[key];
  const delegated = execution?.mode === 'delegation';
  const provider = delegated ? execution.provider : undefined;
  const backends = useDelegationCatalog(api, t, provider);
  // Retain an unavailable saved route while editing another field. Never accept a new one.
  const blocked = promptIds.find((id) => {
    const item = executions[id];
    if (item?.mode !== 'delegation') return false;
    const before = (draft?.originalExecutions ?? base?.promptExecutions)?.[id];
    if (before?.mode === 'delegation' && item.provider === before.provider) return false;
    return (
      !item.provider ||
      backends.loading ||
      !backends.available.some((b) => b.provider === item.provider)
    );
  });
  const setting = edits[key];
  // Saved skill-only bindings have an empty template. Edits to a different prompt
  // must not turn their default text into a blank editor.
  const editing = draft && setting !== draft.original[key];
  const text =
    editing && setting
      ? setting.template
      : setting?.template.trim()
        ? setting.template
        : meta.template;
  const skill = resolvePromptSkill(key, setting);
  const missing = text.trim() ? meta.variables.filter((v) => !text.includes('{' + v + '}')) : [];
  const custom = !!text.trim() && text !== meta.template;
  const dirty = !!draft;
  React.useLayoutEffect(
    () =>
      lock(
        dirty || busy
          ? {
              workspace: { id: workspace.id, title: workspace.title },
              feature: t('prompt'),
              resource: { kind: 'settings' },
              state: busy ? (base ? 'saving' : 'loading') : 'dirty',
            }
          : null,
      ),
    [lock, workspace, t, dirty, busy, base],
  );
  React.useEffect(() => {
    const controller = (owner.current = new AbortController());
    const { signal } = controller;
    setBusy(true);
    setError('');
    setSkillError('');
    setSkills(undefined);
    void api
      .settings(signal)
      .then((data) => {
        if (!signal.aborted) {
          setBase(data);
          setStale(false);
        }
      })
      .catch((cause) => {
        if (!signal.aborted) setError(errorText(cause, t));
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    void (api.request ?? request)(
      { operation: 'listPromptSkills', workspaceId: workspace.id },
      signal,
    )
      .then(parseSkills)
      .then((data) => {
        if (!signal.aborted) setSkills(data);
      })
      .catch((cause) => {
        if (!signal.aborted) setSkillError(errorText(cause, t));
      });
    return () => controller.abort();
  }, [api, workspace.id, revision, t]);
  function update(next: Prompts, routes: ExecutionEdits) {
    setReset(undefined);
    const original = draft?.original ?? base?.prompts ?? {};
    const originalExecutions = draft?.originalExecutions ?? base?.promptExecutions ?? {};
    const unchanged = promptIds.every(
      (entry) =>
        JSON.stringify(next[entry]) === JSON.stringify(original[entry]) &&
        JSON.stringify(routes[entry]) === JSON.stringify(originalExecutions[entry]),
    );
    setDraft(
      unchanged ? undefined : { original, edits: next, originalExecutions, executions: routes },
    );
    setNotice(null);
    setError('');
  }
  function withExecution(value: ExecutionEdit) {
    const routes = { ...executions };
    const initial = (draft?.originalExecutions ?? base?.promptExecutions)?.[key];
    if (value.mode === 'subagent' && initial?.mode !== 'subagent') delete routes[key];
    else routes[key] = value;
    return routes;
  }
  function edit(template: string, binding = setting?.skill, routes = executions) {
    const next: Prompts = {
      ...edits,
      [key]: { template, ...(binding === undefined ? {} : { skill: binding }) },
    };
    if (template === meta.template && binding === undefined) delete next[key];
    update(next, routes);
  }
  async function save() {
    const signal = owner.current?.signal;
    if (!base || stale || busy || blocked || !draft || !signal || signal.aborted) return;
    setBusy(true);
    setError('');
    try {
      const prompts: Prompts = {};
      for (const entry of promptIds) {
        const item = edits[entry];
        if (!item) continue;
        if (item === draft.original[entry]) {
          prompts[entry] = item;
          continue;
        }
        const template = item.template === promptCatalog[entry].template ? '' : item.template;
        if (template.trim() || item.skill !== undefined) prompts[entry] = { ...item, template };
      }
      // Basic settings can be saved independently while this tab keeps a draft.
      const latest = await api.settings(signal);
      if (signal.aborted) return;
      const saved = await api.saveSettings(
        {
          ...latest,
          prompts: Object.keys(prompts).length ? prompts : undefined,
          promptExecutions: Object.keys(executions).length
            ? parsePromptExecutions(executions)
            : undefined,
        },
        { ...latest, prompts: draft.original, promptExecutions: draft.originalExecutions },
        signal,
      );
      if (signal.aborted) return;
      setBase(saved);
      setReset(undefined);
      setDraft();
      setNotice({ tone: 'success', text: t('settingsSaved') });
    } catch (cause) {
      if (!signal.aborted) {
        if (isSettingsConflict(cause)) setStale(true);
        setError(errorText(cause, t));
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  const binding = skill ?? '';
  const source = (
    <CodeEditor
      key={key}
      memory={(buffers.current[key] ??= {})}
      t={t}
      language="prompt"
      text={text}
      dark={dark}
      variables={meta.variables}
      insert={editor}
      editable={!busy}
      label={t(meta.label)}
      onChange={(value) => edit(value)}
      onSave={() => void save()}
    />
  );
  return (
    <section className={css.panel} aria-label={t('settings')} aria-busy={busy}>
      <SettingsTabs
        id={id}
        t={t}
        active="prompt"
        onChange={onChange}
        dirty={dirty}
        busy={busy}
        onClose={onClose}
      />
      <div
        ref={root}
        className={css.body}
        role="tabpanel"
        id={id + '-body'}
        aria-labelledby={id + '-tab-prompt'}
      >
        {(error || stale) && (
          <SettingsFailure
            stale={stale}
            t={t}
            dirty={dirty}
            busy={busy}
            error={error || t('checkStale')}
            reload={() => {
              setDraft();
              setReset(undefined);
              refresh();
            }}
          />
        )}
        {!base && busy && <Skeleton layout="settings" label={t('loading')} />}
        {base && (
          <div className={css.promptForm}>
            <ActionBar
              placement="row"
              leading={
                <div className={css.promptSwitch} role="group" aria-label={t('promptSelector')}>
                  {promptIds.map((item) => (
                    <Button
                      key={item}
                      size="sm"
                      variant="ghost"
                      tone={item === key ? 'business' : 'neutral'}
                      disabled={busy}
                      aria-pressed={item === key}
                      onClick={() => setKey(item)}
                    >
                      {t(promptCatalog[item].label)}
                    </Button>
                  ))}
                </div>
              }
            >
              <span className={css.templateState}>
                {t(custom ? 'promptCustom' : 'promptDefault')}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || (!delegated && !custom && !binding && text === meta.template)}
                tooltip={t('promptResetHint')}
                onClick={() => {
                  edit(
                    meta.template,
                    key === 'traceDiagnosis' ? 'trace-diagnose' : null,
                    withExecution({ mode: 'subagent' }),
                  );
                  setReset({ id: key, previous: draft });
                }}
              >
                {t('promptReset')}
              </Button>
            </ActionBar>
            <div className={css.promptRow} key={'route-' + key}>
              <div className={css.executionField}>
                <label htmlFor={id + '-mode'}>{t('promptExecution')}</label>
                <Select
                  id={id + '-mode'}
                  label={t('promptExecution')}
                  t={t}
                  value={execution?.mode ?? 'subagent'}
                  placeholder={t('promptSubagent')}
                  disabled={busy}
                  describedBy={id + '-execution-note'}
                  options={[
                    { value: 'subagent', label: t('promptSubagent') },
                    { value: 'delegation', label: t('promptDelegation') },
                  ]}
                  onChange={(mode) => {
                    if (mode === (execution?.mode ?? 'subagent')) return;
                    update(
                      edits,
                      withExecution(
                        mode === 'delegation' ? { mode: 'delegation' } : { mode: 'subagent' },
                      ),
                    );
                  }}
                />
              </div>
              {delegated && (
                <>
                  <div className={css.executionField}>
                    <label htmlFor={id + '-backend'}>{t('delegationBackend')}</label>
                    <Select
                      id={id + '-backend'}
                      label={t('delegationBackend')}
                      t={t}
                      value={provider ?? ''}
                      placeholder={provider ?? t('promptSelectBackend')}
                      disabled={busy || backends.loading || backends.failed}
                      describedBy={id + '-execution-note'}
                      invalid={blocked === key && !backends.loading}
                      options={backends.options}
                      onChange={(value) => {
                        const backend = backends.available.find((item) => item.provider === value);
                        if (backend)
                          update(
                            edits,
                            withExecution({ mode: 'delegation', provider: backend.provider }),
                          );
                      }}
                    />
                  </div>
                  <Button
                    variant="outline"
                    tone="neutral"
                    disabled={busy || backends.loading}
                    onClick={backends.refresh}
                  >
                    {t('delegationRefresh')}
                  </Button>
                </>
              )}
            </div>
            <div id={id + '-execution-note'}>
              <p>
                {t(
                  key === 'coding' || key === 'review' || key === 'traceDiagnosis'
                    ? 'codingRoute'
                    : 'promptExecutionNote',
                )}
              </p>
              {delegated && backends.hint && <p role="status">{backends.hint}</p>}
              {delegated && backends.selected && !backends.selected.scoped && !backends.loading && (
                <p className={css.promptWarning} role="status">
                  {t('promptTextOnly')}
                </p>
              )}
              {blocked && !backends.loading && (
                <div className={css.promptRow} role="status">
                  <p className={css.promptWarning}>
                    {t('promptBackendRequired', { name: t(promptCatalog[blocked].label) })}
                  </p>
                  {blocked !== key && (
                    <Button size="sm" onClick={() => setKey(blocked)}>
                      {t(promptCatalog[blocked].label)}
                    </Button>
                  )}
                </div>
              )}
            </div>
            <p>{t(meta.help, { name: meta.defaultSkill })}</p>
            {custom && /\b(?:structured_output|outputSchema)\b/i.test(text) && (
              <p className={css.promptWarning} role="status">
                {t('promptLegacyOutput')}
              </p>
            )}
            {key !== 'ruleJudgment' && (
              <div className={css.promptRow}>
                <label htmlFor={id + '-skill'}>{t('promptSkill')}</label>
                <div className={css.skillPicker}>
                  <Select
                    id={id + '-skill'}
                    t={t}
                    searchable
                    label={t('promptSkill')}
                    placeholder={t('promptUnbound')}
                    disabled={busy || (key === 'traceDiagnosis' && binding === 'trace-diagnose')}
                    value={binding}
                    options={[
                      { value: '', label: t('promptUnbound'), disabled: key === 'traceDiagnosis' },
                      ...(binding && !skills?.includes(binding)
                        ? [
                            {
                              value: binding,
                              label: skills ? t('promptUnavailable', { name: binding }) : binding,
                              disabled: true,
                            },
                          ]
                        : []),
                      ...(skills ?? [])
                        .filter((name) => key !== 'traceDiagnosis' || name === 'trace-diagnose')
                        .map((name) => ({ value: name, label: name })),
                    ]}
                    onChange={(value) => {
                      if (value === binding) return;
                      edit(text, value || null);
                      setReset({ id: key, previous: draft, binding: true });
                    }}
                  />
                </div>
                {binding && onSkill && (
                  <Button size="sm" disabled={busy} onClick={() => onSkill(binding)}>
                    {t('skillVariables')}
                  </Button>
                )}
                {binding && (
                  <Button size="sm" disabled={busy} onClick={() => setPreview(binding)}>
                    {t('previewSkill')}
                  </Button>
                )}
              </div>
            )}
            {skillError && (
              <div role="alert" className={css.promptRow}>
                {skillError}
                <Button size="sm" onClick={refresh}>
                  {t('refresh')}
                </Button>
              </div>
            )}
            <div className={css.promptRow}>
              <span>{t('promptLength', { count: text.length })}</span>
              <Button
                size="sm"
                disabled={busy || text === meta.template}
                onClick={() => {
                  edit(meta.template);
                  setReset({ id: key, previous: draft });
                }}
              >
                {t('promptOnly')}
              </Button>
              {reset?.id === key && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setDraft(reset.previous);
                    setReset(undefined);
                  }}
                >
                  {t(reset.binding ? 'undoSkill' : 'promptUndo')}
                </Button>
              )}
              <Button size="sm" disabled={busy} onClick={() => setFull(true)}>
                {t('promptFull')}
              </Button>
            </div>
            {full ? (
              <Modal t={t} size="full" title={t(meta.label)} onClose={() => setFull(false)}>
                <div className={css.promptLarge}>{source}</div>
              </Modal>
            ) : (
              <div className={css.promptSource}>{source}</div>
            )}
            {!!missing.length && (
              <p className={css.promptWarning} id={id + '-warning'} role="status">
                {t('promptMissing', { names: missing.map((v) => '{' + v + '}').join(', ') })}
              </p>
            )}
            <details key={key}>
              <DisclosureSummary>
                {t('promptVariables')} · {meta.format}
              </DisclosureSummary>
              <div className={css.promptRow}>
                {meta.variables.map((variable) => {
                  const token = '{' + variable + '}';
                  return (
                    <Button
                      key={variable}
                      size="sm"
                      disabled={busy}
                      aria-label={token}
                      data-used={text.includes(token)}
                      onClick={() => editor.current?.(token)}
                    >
                      {token}
                    </Button>
                  );
                })}
              </div>
              <p>{t(meta.output)}</p>
              <p>{t('promptReferences')}</p>
            </details>
          </div>
        )}
      </div>
      <ActionBar placement="page">
        {dirty && (
          <Button
            disabled={busy}
            onClick={() => {
              setDraft();
              setReset(undefined);
              setError('');
            }}
          >
            {t('cancel')}
          </Button>
        )}
        {!base && !busy && <Button onClick={refresh}>{t('refresh')}</Button>}
        <Button
          variant="primary"
          disabled={!dirty || busy || stale || !base || !!blocked}
          onClick={() => void save()}
        >
          {t(busy && base ? 'savingDocument' : 'save')}
        </Button>
      </ActionBar>
      {preview && (
        <SkillPreview read={readSkill} name={preview} t={t} close={() => setPreview('')} />
      )}
      <Notification duration={3000} notice={notice} onDismiss={setNotice} />
    </section>
  );
}
