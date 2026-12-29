import { consumers, suggested } from './batch';
import { SearchField } from './SearchField';
import * as React from 'react';
import { type CodingTask, type TaskPlan } from '../shared/taskPlan';
import { Button, Checkbox, DisclosureSummary, Input, TextArea } from './Controls';
import { DiscardDialog, Modal } from './Modal';
import type { Translate } from './locale';
import css from './task-plan.module.css';

const fields = [
  ['title', 'planTitle'],
  ['goal', 'planGoal'],
  ['scope', 'planScope'],
  ['acceptance', 'planAcceptance'],
  ['coordination', 'planExternal'],
] as const;

export function TaskEditor({
  plan,
  original,
  t,
  busy,
  error,
  close,
  save,
}: {
  plan: TaskPlan;
  original?: CodingTask;
  t: Translate;
  busy: boolean;
  error: string;
  close: () => void;
  save: (task: CodingTask) => void;
}) {
  const [initial] = React.useState<CodingTask>(
    () =>
      original ?? {
        id: 'new-' + crypto.getRandomValues(new Uint32Array(4)).join('-'),
        title: '',
        goal: '',
        scope: '',
        acceptance: '',
        coordination: '',
        points: [],
        sections: [],
        sources: [],
        codes: [],
        dependsOn: [],
      },
  );
  const [filter, search] = React.useState('');
  const [task, edit] = React.useState(initial);
  const [discard, ask] = React.useState(false);
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0);
  const form = React.useRef<HTMLDivElement>(null);
  const prefix = React.useId();
  const issues = new Map<keyof CodingTask, string>();
  for (const [key] of fields) {
    const value = task[key];
    if (key !== 'coordination' && !value.trim()) issues.set(key, t('planMissingField'));
    else if (new TextEncoder().encode(value).length > (key === 'title' ? 384 : 4096))
      issues.set(key, t('planTooLong'));
  }
  for (const key of ['points', 'sections', 'sources'] as const)
    if (!task[key].length) issues.set(key, t('planMissingLink'));

  React.useLayoutEffect(() => {
    if (!attempt) return;
    const invalid = form.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (!invalid) return;
    (invalid.querySelector<HTMLInputElement>('input') ?? invalid).focus();
    invalid.scrollIntoView({ block: 'nearest' });
  }, [attempt]);

  function validation(key: keyof CodingTask) {
    if (attempt && issues.has(key))
      return { 'aria-invalid': true, 'aria-describedby': prefix + key } as const;
  }
  function hint(key: keyof CodingTask) {
    return attempt && issues.has(key) ? (
      <span className={css.issue} id={prefix + key}>
        {issues.get(key)}
      </span>
    ) : null;
  }
  function dismiss() {
    if (busy) return;
    if (JSON.stringify(initial) === JSON.stringify(task)) close();
    else ask(true);
  }
  function options<K extends 'points' | 'sections' | 'sources' | 'codes' | 'dependsOn'>(
    key: K,
    title: string,
    rows: { id: CodingTask[K][number]; label: string }[],
  ) {
    if (!rows.length) return null;
    const visible =
      key === 'sources'
        ? rows.filter((row) => row.label.toLowerCase().includes(filter.trim().toLowerCase()))
        : rows;
    const selected: readonly (number | string)[] = task[key];
    return (
      <fieldset className={css.choices} disabled={busy} {...validation(key)}>
        <legend>
          {title} · {selected.length}/{rows.length}
        </legend>
        {key === 'sources' && rows.length > 6 && (
          <SearchField
            inline
            disabled={busy}
            value={filter}
            onChange={search}
            label={title}
            clearLabel={t('clearSearch')}
          />
        )}
        <div>
          {!visible.length && <p role="status">{t('noOptions')}</p>}
          {visible.map(({ label, id }) => (
            <label key={id}>
              <Checkbox
                checked={selected.includes(id)}
                onChange={(e) =>
                  edit({
                    ...task,
                    [key]: e.target.checked ? [...selected, id] : selected.filter((v) => v !== id),
                  })
                }
              />
              {label}
            </label>
          ))}
        </div>
        {hint(key)}
      </fieldset>
    );
  }
  if (discard)
    return (
      <DiscardDialog
        t={t}
        title={t('planEditTitle')}
        message={t('planEditDiscard')}
        onCancel={() => ask(false)}
        onDiscard={close}
      />
    );
  return (
    <Modal
      showCancel
      t={t}
      title={t(original ? 'planEdit' : 'planAdd')}
      busy={busy}
      onClose={dismiss}
      size="wide"
      footer={
        <Button
          variant="primary"
          disabled={busy}
          onClick={() =>
            issues.size ? retry() : save({ ...task, coordination: task.coordination.trim() })
          }
        >
          {t(busy ? 'planSaving' : 'planSave')}
        </Button>
      }
    >
      <div ref={form} className={css.editor}>
        <div>
          {fields.map(([key, label]) => {
            const props = {
              ...validation(key),
              'aria-label': t(label),
              disabled: busy,
              value: task[key],
              required: key !== 'coordination',
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                edit({ ...task, [key]: e.target.value }),
            };
            return (
              <label key={key}>
                {t(label)}
                {key === 'title' ? (
                  <Input {...props} data-initial-focus />
                ) : (
                  <TextArea {...props} rows={key === 'coordination' ? 2 : 3} />
                )}
                {hint(key)}
              </label>
            );
          })}
        </div>
        <div>
          {options(
            'points',
            t('planPoints'),
            plan.points.map(({ title }, i) => ({
              id: i + 1,
              label: 'R' + (i + 1) + ' · ' + title,
            })),
          )}
          {options(
            'sections',
            t('solutionChapters'),
            plan.sections.map(({ title }, i) => ({ id: i + 1, label: title })),
          )}
          {options(
            'sources',
            t('planSources'),
            plan.evidence.map(({ path, start, end }, i) => ({
              id: i + 1,
              label: 'E' + (i + 1) + ' · ' + path + ' L' + start + '–' + end,
            })),
          )}
          {options(
            'dependsOn',
            t('planBefore'),
            plan.tasks.flatMap(({ id, title }, i) =>
              id === task.id
                ? []
                : [{ id, label: 'T' + String(i + 1).padStart(2, '0') + ' · ' + title }],
            ),
          )}
          {options(
            'codes',
            t('planCodes'),
            plan.codes.map((id) => ({ id, label: id })),
          )}
        </div>
      </div>
      {!!issues.size && <p>{t('planRequired')}</p>}
      {original && (
        <details>
          <DisclosureSummary>
            {t('batchConsumers')} · {consumers(plan, new Set([original.id])).length}
          </DisclosureSummary>
          <p>
            {consumers(plan, new Set([original.id]))
              .map((x) => x.title)
              .join(' · ')}
          </p>
          <p>
            {t('batchCheckFiles')} ·{' '}
            {suggested(
              plan,
              new Set([original.id, ...consumers(plan, new Set([original.id])).map((x) => x.id)]),
            )}
          </p>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
