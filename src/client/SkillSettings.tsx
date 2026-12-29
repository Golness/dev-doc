import * as React from 'react';
import { promptIds, promptCatalog, resolvePromptSkill, type PromptId } from '../shared/prompts';
import { ActionBar } from './ActionBar';
import { Button, Input, DisclosureSummary } from './Controls';
import { Modal } from './Modal';
import { Select } from './Select';
import { SettingsTabs, type SettingsTab } from './SettingsTabs';
import { useNavigationLock } from './NavigationLockContext';
import { request, type Api } from './api';
import { errorText, isSettingsConflict } from './errors';
import css from './settings.module.css';
import s from './skillSettings.module.css';
import type { Workspace } from '../shared/workspace';
import type { Translate } from './locale';
import {
  parseSkillList,
  parseSkillReply,
  validTraceTarget,
  sameEndpoint,
  expandKey,
  validValue,
  variableKeys,
  type Source,
  type Edit,
  type SkillAction,
  type SkillItem,
  type Detail,
  type SecretChange,
  type Variable,
} from '../shared/skills';

type Target = { name: string; source: Source; environment: string };
type Drafts = Record<string, Edit>;
type Operation = 'test' | 'select' | 'save';
const keyOf = (item: Target) => [item.name, item.source, item.environment].join('/');
function original({
  name,
  source,
  digest,
  binding,
  revision,
  mode,
  environment,
  values,
}: Detail): Edit {
  return { name, source, digest, binding, revision, mode, environment, values, secrets: {} };
}
const configKey = 'AI_DEVELOPMENT_STANDARDS_CONFIG';

export function SkillSettings({
  workspace,
  api,
  t,
  initial,
  onChange,
  onClose,
  onDirty,
}: {
  onDirty?: (descriptions: string[]) => void;
  workspace: Workspace;
  api: Api;
  t: Translate;
  initial?: { name: string };
  onChange: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const id = React.useId(),
    lock = useNavigationLock();
  const [items, setItems] = React.useState<SkillItem[]>([]);
  const [scenes, setScenes] = React.useState<Record<string, PromptId[]>>({});
  const [modeConfirm, setModeConfirm] = React.useState<Edit>();
  const [target, setTarget] = React.useState<Target>();
  const [detail, setDetail] = React.useState<Detail>();
  const [drafts, setDrafts] = React.useState<Drafts>({});
  const [error, setError] = React.useState(''),
    [notice, setNotice] = React.useState('');
  const [conflict, setConflict] = React.useState(false);
  const [busy, setBusy] = React.useState<Operation | 'load'>();
  const [confirm, setConfirm] = React.useState<Operation>();
  const owner = React.useRef<AbortController | undefined>(undefined);
  const composing = React.useRef(false);
  const fields = React.useRef<HTMLDivElement>(null);
  const dirty = Object.keys(drafts).length > 0;
  React.useEffect(() => {
    onDirty?.(Object.keys(drafts));
  }, [drafts, onDirty]);
  React.useEffect(() => {
    const ctl = new AbortController();
    void api
      .settings(ctl.signal)
      .then((config) => {
        if (ctl.signal.aborted) return;
        const found: Record<string, PromptId[]> = Object.create(null);
        for (const id of promptIds) {
          const name = resolvePromptSkill(id, config.prompts?.[id]);
          if (name) (found[name] ??= []).push(id);
        }
        setScenes(found);
      })
      .catch(() => {});
    return () => ctl.abort();
  }, [api, workspace.id]);
  const current = items.find((x) => x.name === target?.name);
  const key = target ? keyOf(target) : '';
  const draft = drafts[key];
  const edit = detail ? (draft ?? original(detail)) : undefined;
  const changed = !!detail && detail.source !== detail.selected;
  const stale =
    !!detail &&
    (conflict ||
      (!!draft &&
        (draft.revision !== detail.revision ||
          draft.digest !== detail.digest ||
          draft.binding !== detail.binding)));
  const removed = !!edit && Object.values(edit.secrets).some((x) => x.action === 'clear');
  const prod = edit?.environment === 'PROD';
  const targetChanged =
    edit &&
    detail &&
    edit.mode === 'managed' &&
    detail.schema?.variables.some((v) => {
      if (v.type !== 'url') return false;
      const k = expandKey(v.key, edit.environment);
      return !sameEndpoint(
        edit.values[k] ?? String(v.default ?? ''),
        detail.values[k] ?? String(v.default ?? ''),
      );
    });
  const needsCredential = !!(
    targetChanged &&
    detail &&
    edit &&
    detail.configured.some((k) => !edit.secrets[k])
  );
  const sourceLabel = (source: Source) => t(source === 'local' ? 'skillLocal' : 'skillBundled');
  React.useLayoutEffect(
    () =>
      lock(
        dirty || busy
          ? {
              workspace: { id: workspace.id, title: workspace.title },
              feature: t('skillSettings'),
              resource: { kind: 'settings' },
              state: busy ? (busy === 'load' ? 'loading' : 'saving') : 'dirty',
            }
          : null,
      ),
    [lock, dirty, busy, workspace, t],
  );
  function reset() {
    setError('');
    setNotice('');
    setConflict(false);
  }
  function run(op: Operation | 'load', work: (signal: AbortSignal) => Promise<void>) {
    owner.current?.abort();
    const ctl = (owner.current = new AbortController());
    setBusy(op);
    reset();
    void work(ctl.signal)
      .catch((cause) => {
        if (ctl.signal.aborted) return;
        setConflict(isSettingsConflict(cause));
        setError(op === 'load' ? errorText(cause, t) : t('skillInvalid'));
      })
      .finally(() => {
        if (!ctl.signal.aborted) setBusy(undefined);
      });
  }
  async function send(input: SkillAction, signal: AbortSignal) {
    const result = await (api.request ?? request)(
      { operation: 'skillSettings', workspaceId: workspace.id, request: input },
      signal,
    );
    signal.throwIfAborted();
    return result;
  }
  function open(next?: Target) {
    run('load', async (signal) => {
      let selected = next;
      if (!selected) {
        const list = parseSkillList(await send({ action: 'list' }, signal));
        setItems(list);
        const item = initial ? list.find((x) => x.name === initial.name) : list[0];
        if (!item) {
          setTarget(undefined);
          setDetail(undefined);
          setError((initial ? initial.name + ' · ' : '') + t('skillUnavailableHint'));
          return;
        }
        selected = { name: item.name, source: item.source, environment: '' };
      }
      setTarget(selected);
      setDetail(undefined);
      const input = { action: 'read' as const, ...selected };
      const data = parseSkillReply(input, await send(input, signal));
      setDrafts((old) => {
        const key = keyOf(data),
          draft = old[key];
        if (
          !draft ||
          (draft.digest === data.digest &&
            draft.binding === data.binding &&
            draft.revision === data.revision)
        )
          return old;
        return { ...old, [key]: { ...draft, secrets: {} } };
      });
      setDetail(data);
      setTarget({ name: data.name, source: data.source, environment: data.environment });
    });
  }
  React.useEffect(() => {
    open();
    return () => owner.current?.abort();
  }, [workspace.id, initial]);
  function change(next?: Edit) {
    reset();
    setDrafts((old) => {
      const all = { ...old };
      if (next) all[key] = next;
      else delete all[key];
      return all;
    });
  }
  function setValue(k: string, value?: string) {
    if (!edit) return;
    const values = { ...edit.values },
      secrets = { ...edit.secrets };
    if (value === undefined) delete values[k];
    else values[k] = value;
    if (
      !sameEndpoint(values[k], edit.values[k]) &&
      detail?.schema?.variables.some(
        (v) => v.type === 'url' && expandKey(v.key, edit.environment) === k,
      )
    )
      for (const key of Object.keys(secrets))
        if (secrets[key].action !== 'clear') delete secrets[key];
    change({ ...edit, values, secrets });
  }
  function secret(k: string, intent?: SecretChange) {
    if (!edit) return;
    const secrets = { ...edit.secrets };
    if (intent) secrets[k] = intent;
    else delete secrets[k];
    change({ ...edit, secrets });
  }
  function submit(op: Operation, confirmed = false) {
    if (!edit || !detail || busy || composing.current || stale) return;
    if (op !== 'select' && edit.mode === 'managed') {
      for (const [i, v] of (detail.schema?.variables ?? []).entries()) {
        const k = expandKey(v.key, edit.environment),
          intent = edit.secrets[k];
        const fieldValue = edit.values[k] ?? String(v.default ?? '');
        const invalid =
          v.kind === 'credential'
            ? intent?.action === 'replace'
              ? intent.parts.some((p) => !p.trim())
              : op === 'test' &&
                v.required &&
                intent?.action !== 'share' &&
                (intent || !detail.configured.includes(k))
            : (op === 'test' || k in edit.values) &&
              (!validValue(v, fieldValue) ||
                (edit.name === 'trace-diagnose' &&
                  !!fieldValue &&
                  !validTraceTarget(k, fieldValue, edit.environment)));
        if (!v.locked && invalid) {
          setError(v.label + ' · ' + t('skillInvalid'));
          fields.current
            ?.querySelector<HTMLElement>(
              '[data-field="' + i + '"] input,[data-field="' + i + '"] button',
            )
            ?.focus();
          return;
        }
      }
    }
    if (!confirmed && (op === 'select' || prod || (op === 'save' && removed))) {
      setConfirm(op);
      return;
    }
    setConfirm(undefined);
    run(op, async (signal) => {
      const input = { action: op, edit };
      const data = parseSkillReply(input, await send(input, signal));
      if (op === 'test') {
        setNotice(t('skillVerified'));
        return;
      }
      setDetail(data);
      setItems((old) =>
        old.map((x) => (x.name === data.name ? { ...x, source: data.selected, healthy: true } : x)),
      );
      setDrafts((old) => {
        const all = { ...old };
        if (op === 'save') delete all[key];
        for (const [k, x] of Object.entries(all))
          if (x.name === edit.name && x.revision === edit.revision)
            all[k] = { ...x, revision: data.revision };
        return all;
      });
      setNotice(t('skillSaved'));
    });
  }
  function field(v: Variable, i: number) {
    if (!edit || !detail) return null;
    const k = expandKey(v.key, edit.environment),
      parts = variableKeys(v, edit.environment);
    const val = edit.values[k] ?? String(v.default ?? '');
    const intent = edit.secrets[k],
      bound = detail.configured.includes(k);
    const options = v.type === 'boolean' ? ['true', 'false'] : v.options;
    const disabled = !!busy || changed || stale;
    const label = v.label + (v.required ? ' · ' + t('skillRequired') : '');
    const newSecret = (a: string[]) => secret(k, { action: 'replace', parts: a });
    const url = expandKey('AI_{ENV}_ES_URL', edit.environment);
    return (
      <div key={k} data-field={i} className={s.field}>
        <div className={s.group}>
          <strong>{label}</strong>
          <small>{t(v.kind === 'credential' ? 'skillSecret' : 'skillValue')}</small>
          {v.kind === 'value' && k in edit.values && (
            <Button disabled={disabled} onClick={() => setValue(k)}>
              {t('skillReset')}
            </Button>
          )}
        </div>
        <code>{parts.join(' / ')}</code>
        {v.kind === 'credential' ? (
          <>
            <div className={s.group}>
              <span>
                {t(
                  intent?.action === 'clear'
                    ? 'skillRemove'
                    : intent
                      ? 'skillDraft'
                      : bound
                        ? 'skillBound'
                        : 'skillEmpty',
                )}
              </span>
              {intent?.action === 'share' && (
                <small>
                  {t('skillShare')} · {intent.from}
                </small>
              )}
              {v.locked ? (
                <small>{t('skillReadOnly')}</small>
              ) : intent ? (
                <Button disabled={disabled} onClick={() => secret(k)}>
                  {t('skillRevert')}
                </Button>
              ) : (
                <>
                  <Button disabled={disabled} onClick={() => newSecret(parts.map(() => ''))}>
                    {t('skillChange')}
                  </Button>
                  {k === 'ES_AUTH' &&
                    edit.environment !== 'PROD' &&
                    Object.entries(detail.reusable)
                      .filter(([, address]) => sameEndpoint(address, edit.values[url]))
                      .map(([from]) => (
                        <Button
                          key={from}
                          disabled={disabled}
                          onClick={() => secret(k, { action: 'share', from })}
                        >
                          {t('skillShare')} · {from}
                        </Button>
                      ))}
                  {bound && (
                    <Button disabled={disabled} onClick={() => secret(k, { action: 'clear' })}>
                      {t('skillRemove')}
                    </Button>
                  )}
                </>
              )}
            </div>
            {bound && targetChanged && !intent && <p role="alert">{t('skillMismatch')}</p>}
            {intent?.action === 'replace' &&
              parts.map((p, j) => {
                const hint = t(parts.length === 1 ? 'skillKey' : j ? 'skillPassword' : 'skillUser');
                return (
                  <Input
                    key={p}
                    disabled={disabled}
                    aria-label={hint}
                    placeholder={hint}
                    autoComplete="new-password"
                    type="password"
                    value={intent.parts[j]}
                    onChange={(e) =>
                      newSecret(
                        intent.parts.map((x, index) => (index === j ? e.currentTarget.value : x)),
                      )
                    }
                  />
                );
              })}
          </>
        ) : v.locked ? (
          <small>{t('skillAutoDir')}</small>
        ) : (
          <>
            {options ? (
              <Select
                id={id + k}
                t={t}
                label={label}
                disabled={disabled}
                value={val}
                placeholder={t('skillDefault')}
                options={options.map((x) => ({
                  value: x,
                  label:
                    v.type === 'boolean' ? t(x === 'true' ? 'skillEnabled' : 'skillDisabled') : x,
                }))}
                onChange={(x) => setValue(k, x)}
              />
            ) : (
              <Input
                aria-label={label}
                disabled={disabled}
                type={v.type === 'integer' ? 'number' : 'text'}
                value={val}
                min={v.minimum}
                max={v.maximum}
                onChange={(e) => setValue(k, e.currentTarget.value)}
              />
            )}
            {k === configKey && (
              <div className={s.group}>
                <small>{t('skillFileHint')}</small>
                <Button disabled={disabled} onClick={() => setValue(k, '@env')}>
                  {t('skillConfigSource')}
                </Button>
              </div>
            )}
            {v.default !== undefined && (
              <small>
                {t('skillDefault')} · {String(v.default)}
              </small>
            )}
          </>
        )}
      </div>
    );
  }
  return (
    <section className={css.panel} aria-label={t('settings')} aria-busy={!!busy}>
      <SettingsTabs
        id={id}
        t={t}
        active="skillSettings"
        dirty={dirty}
        busy={!!busy}
        onChange={onChange}
        onClose={onClose}
      />
      <div
        className={css.body}
        role="tabpanel"
        id={id + '-body'}
        aria-labelledby={id + '-tab-skillSettings'}
      >
        <div
          className={s.content}
          ref={fields}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
        >
          <div className={s.row}>
            <Select
              searchable
              t={t}
              id={id + '-list'}
              label={t('skillList')}
              disabled={!!busy}
              placeholder={t('skillList')}
              options={items.map((x) => ({
                label: x.name + ' · ' + sourceLabel(x.source) + (x.healthy ? '' : ' !'),
                value: x.name,
              }))}
              value={current?.name ?? ''}
              onChange={(name) => {
                const x = items.find((item) => item.name === name);
                if (x) open({ name, source: x.source, environment: '' });
              }}
            />
          </div>
          {dirty && (
            <div className={s.group}>
              <small>{t('skillDraft')}</small>
              {Object.entries(drafts).map(([k, x]) => (
                <Button
                  key={k}
                  disabled={!!busy}
                  aria-pressed={k === key}
                  onClick={() =>
                    open({ name: x.name, source: x.source, environment: x.environment })
                  }
                >
                  {x.name} {x.environment}
                </Button>
              ))}
            </div>
          )}
          {current && (
            <div className={s.row}>
              <div>
                <strong>
                  {t('skillWorkspace')} · {workspace.title}
                </strong>
                <small>
                  {t('skillOrigin')} · {sourceLabel(current.source)}
                </small>
              </div>
              {current.available.length > 1 || !current.healthy
                ? current.available.map((source) => (
                    <Button
                      disabled={!!busy}
                      key={source}
                      aria-pressed={source === target?.source}
                      onClick={() => open({ name: current.name, source, environment: '' })}
                    >
                      {sourceLabel(source)}
                    </Button>
                  ))
                : null}
            </div>
          )}
          {detail && edit && (
            <>
              <div className={s.field}>
                <small>
                  {t('skillScope')} ·{' '}
                  {scenes[detail.name]?.map((id) => t(promptCatalog[id].label)).join(' / ') ??
                    t('skillOptional')}
                </small>
                <small>
                  {t('skillOrigin')} · {sourceLabel(detail.source)} {detail.version} ·{' '}
                  {t('skillRevision')} {detail.revision}
                </small>
                {detail.latest ? (
                  <details>
                    <DisclosureSummary>
                      {t('skillLast')} ·{' '}
                      {t(
                        (
                          {
                            name: 'skillByName',
                            native: 'skillNative',
                            copy: 'skillCopy',
                            shared: 'skillShared',
                          } as const
                        )[detail.latest.method],
                      )}{' '}
                      ·{' '}
                      {t(
                        (
                          {
                            prepared: 'skillAutomatic',
                            completed: 'skillCompleted',
                            failed: 'skillFailed',
                            cancelled: 'skillAborted',
                          } as const
                        )[detail.latest.outcome],
                      )}
                    </DisclosureSummary>
                    <code>
                      {detail.latest.path} · {t('skillRevision')} {detail.latest.revision}
                    </code>
                    <p>{t('skillLatestHint')}</p>
                  </details>
                ) : (
                  <small>{t('skillNotRun')}</small>
                )}
              </div>
              <details>
                <DisclosureSummary>
                  SKILL.md · {t('skillFiles')} ({detail.files.length})
                </DisclosureSummary>
                <p>
                  <code>{detail.path}</code>
                </p>
                <code>
                  {t('skillDigest')} · {detail.digest}
                </code>
                <pre>{detail.files.join('\n')}</pre>
                <pre>{detail.content}</pre>
              </details>
              {detail.schema && (
                <details>
                  <DisclosureSummary>{t('skillSchema')} · devdoc.json</DisclosureSummary>
                  <pre>{JSON.stringify(detail.schema, null, 2)}</pre>
                </details>
              )}
              {changed && <p>{t('skillSwitchHint')}</p>}
              {detail.name === 'development-standards' && (
                <div className={s.field}>
                  <strong>
                    {t('skillProject')} · {detail.project || t('skillEmpty')}
                  </strong>
                  <small>{detail.connection || t('skillEmpty')}</small>
                  {detail.mismatch && <p role="alert">{t('skillMismatch')}</p>}
                </div>
              )}
              {detail.schema?.environments && (
                <div className={s.group}>
                  <strong className={s.environment}>{t('skillEnvironment')}</strong>
                  {detail.schema.environments.map((environment) => (
                    <Button
                      disabled={!!busy}
                      key={environment}
                      aria-pressed={edit.environment === environment}
                      onClick={() => open({ name: edit.name, source: edit.source, environment })}
                    >
                      {environment}
                    </Button>
                  ))}
                </div>
              )}
              {detail.name === 'trace-diagnose' && detail.schema && (
                <div className={s.group}>
                  {(['managed', 'compat'] as const).map((mode) => (
                    <Button
                      disabled={changed || !!busy || stale}
                      key={mode}
                      aria-pressed={edit.mode === mode}
                      onClick={() => {
                        if (mode === edit.mode) return;
                        const next = { ...original(detail), mode };
                        if (
                          draft &&
                          (Object.keys(edit.secrets).length ||
                            JSON.stringify(edit.values) !== JSON.stringify(detail.values))
                        )
                          setModeConfirm(next);
                        else change(mode === detail.mode ? undefined : next);
                      }}
                    >
                      {t(mode === 'managed' ? 'skillManaged' : 'skillCompat')}
                    </Button>
                  ))}
                </div>
              )}
              {edit.mode === 'compat' ? (
                <p>{t('skillCompatHelp')}</p>
              ) : detail.schema?.variables.length ? (
                <>
                  <p>{t('skillAuto')}</p>
                  {detail.schema.variables
                    .map((v, i) => ({ v, i }))
                    .sort((a, b) => Number(!!b.v.required) - Number(!!a.v.required))
                    .map(({ v, i }) => field(v, i))}
                  <details>
                    <DisclosureSummary>{t('skillEffective')}</DisclosureSummary>
                    <pre>
                      {JSON.stringify(
                        Object.fromEntries(
                          detail.schema.variables
                            .filter((v) => v.kind === 'value')
                            .map((v) => {
                              const k = expandKey(v.key, edit.environment);
                              return [
                                k,
                                v.locked
                                  ? t('skillAutomatic')
                                  : (edit.values[k] ?? v.default ?? t('skillEmpty')),
                              ];
                            }),
                        ),
                        null,
                        2,
                      )}
                    </pre>
                  </details>
                </>
              ) : (
                <p>{t('skillNoFields')}</p>
              )}
            </>
          )}
          {stale && detail && (
            <div className={s.group}>
              <span role="alert">
                {t('skillStale')} · {detail.revision}
              </span>
              <Button disabled={!!busy} onClick={() => open(target)}>
                {t('skillLatest')}
              </Button>
              {!conflict && draft && <pre>{JSON.stringify(detail.values, null, 2)}</pre>}
              {!conflict &&
                draft &&
                draft.digest === detail.digest &&
                draft.binding === detail.binding && (
                  <Button
                    disabled={!!busy}
                    onClick={() => change({ ...original(detail), values: draft.values })}
                  >
                    {t('skillRestoreValues')}
                  </Button>
                )}
            </div>
          )}
          {!stale && error && (
            <div role="alert">
              {error} {!detail && target && t('skillUnavailableHint')}
            </div>
          )}
          {notice && <div role="status">{notice}</div>}
        </div>
      </div>
      <ActionBar placement="page">
        {!detail && (
          <Button disabled={!!busy} onClick={() => open(target)}>
            {t('refresh')}
          </Button>
        )}
        {draft && (
          <Button disabled={!!busy} onClick={() => change()}>
            {t('cancel')}
          </Button>
        )}
        {busy === 'test' ? (
          <Button
            onClick={() => {
              owner.current?.abort();
              setBusy(undefined);
            }}
          >
            {t('skillCancelTest')}
          </Button>
        ) : changed ? (
          <Button variant="primary" disabled={!!busy || stale} onClick={() => submit('select')}>
            {t('skillSwitch')}
          </Button>
        ) : (
          detail?.schema && (
            <>
              <Button disabled={!!busy || stale || needsCredential} onClick={() => submit('test')}>
                {t('skillCheck')}
              </Button>
              <Button
                disabled={!draft || !!busy || stale || needsCredential}
                variant="primary"
                onClick={() => submit('save')}
              >
                {t('save')}
              </Button>
            </>
          )
        )}
      </ActionBar>
      {modeConfirm && (
        <Modal
          size="compact"
          showCancel
          t={t}
          title={t('skillMode')}
          onClose={() => setModeConfirm(undefined)}
          footer={
            <Button
              tone="danger"
              onClick={() => {
                change(modeConfirm.mode === detail?.mode ? undefined : modeConfirm);
                setModeConfirm(undefined);
              }}
            >
              {t('discardChanges')}
            </Button>
          }
        >
          <p>{t('skillDiscardMode')}</p>
        </Modal>
      )}
      {confirm && (
        <Modal
          size="compact"
          showCancel
          t={t}
          title={t(
            confirm === 'select' ? 'skillSwitch' : confirm === 'test' ? 'skillCheck' : 'save',
          )}
          onClose={() => setConfirm(undefined)}
          footer={
            <Button variant="primary" onClick={() => submit(confirm, true)}>
              {t(confirm === 'select' ? 'skillSwitch' : confirm === 'test' ? 'skillCheck' : 'save')}
            </Button>
          }
        >
          {confirm === 'select' && <p>{t('skillSwitchHint')}</p>}
          {prod && <p>{t('skillProd')}</p>}
          {removed && confirm === 'save' && <p>{t('skillRemoveHint')}</p>}
        </Modal>
      )}
    </section>
  );
}
