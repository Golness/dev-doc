import { RulePreview } from './RulePreview';
import * as React from 'react';
import type { RulePage } from '../shared/applicableRules';
import type { Rule } from '../shared/ruleCatalog';
import type { Translate } from './locale';
import { Modal } from './Modal';
import { Button, DisclosureSummary } from './Controls';
import { ActionBar } from './ActionBar';
import { Segments } from './Segments';
import { CopyButton } from './CopyButton';
import css from './rules.module.css';

type Dialog = { t: Translate; close: () => void };
export function RuleChanges({
  t,
  change,
  index,
  evidence,
  busy,
  error,
  close,
  decide,
}: Dialog & {
  change: NonNullable<RulePage['difference']>;
  index: ReadonlyMap<string, Rule>;
  evidence: RulePage['evidence'];
  busy: boolean;
  error: string;
  decide: (accepted: string[]) => void;
}) {
  const [accepted, setAccepted] = React.useState(() => new Set<string>());
  const add = change.add.filter((id) => accepted.has(id)).length;
  const remove = accepted.size - add;
  return (
    <Modal
      size="large"
      busy={busy}
      t={t}
      title={t('ruleDiffTitle')}
      onClose={close}
      footer={
        <>
          {error ? (
            <span role="alert">{error}</span>
          ) : (
            <span role="status">{t('ruleDiffSummary', { add, remove })}</span>
          )}
          <Button data-initial-focus disabled={busy} onClick={close}>
            {t('cancel')}
          </Button>
          <Button disabled={busy} variant="primary" onClick={() => decide([...accepted])}>
            {t('ruleDiffConfirm')}
          </Button>
        </>
      }
    >
      <ActionBar placement="row" leading={<small>{t('ruleDiffHelp')}</small>}>
        <Button size="sm" disabled={busy} onClick={() => setAccepted(new Set())}>
          {t('ruleKeep')}
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => setAccepted(new Set([...change.add, ...change.remove]))}
        >
          {t('ruleAdopt')}
        </Button>
      </ActionBar>
      {(['add', 'remove'] as const).map(
        (group) =>
          change[group].length > 0 && (
            <details open key={group} className={css.changeGroup}>
              <DisclosureSummary>
                {t(group === 'add' ? 'ruleDiffAdd' : 'ruleDiffRemove')} · {change[group].length}
              </DisclosureSummary>
              {change[group].map((id) => {
                const rule = index.get(id);
                return (
                  <div key={id} className={css.change}>
                    <div className={css.changeTitle}>
                      <code className={css.ruleId}>{id}</code> {rule?.title || t('rulesMissing')}
                    </div>
                    <Segments
                      label={id}
                      disabled={busy}
                      value={accepted.has(id) ? 'accept' : 'keep'}
                      options={[
                        {
                          value: 'keep',
                          label: t(group === 'add' ? 'ruleDiffSkip' : 'ruleDiffKeep'),
                        },
                        {
                          value: 'accept',
                          label: t(group === 'add' ? 'ruleDiffInclude' : 'ruleDiffRemove'),
                        },
                      ]}
                      onChange={(value) =>
                        setAccepted((previous) => {
                          const next = new Set(previous);
                          if (value === 'accept') next.add(id);
                          else next.delete(id);
                          return next;
                        })
                      }
                    />
                    <small>
                      {evidence.find((row) => row.id === id)?.reason ||
                        t(group === 'remove' ? 'ruleNoMatch' : 'rulesUnclear')}
                    </small>
                    {rule && <RulePreview rule={rule} t={t} />}
                  </div>
                );
              })}
            </details>
          ),
      )}
    </Modal>
  );
}
export function RuleListPreview({
  t,
  valid,
  excluded,
  path,
  close,
}: Dialog & {
  valid: string[];
  excluded: { id: string; reason: string }[];
  path: string;
}) {
  const value = valid.map((id) => '- ' + id + '\n').join('');
  return (
    <Modal
      t={t}
      title={t('rulesPreview')}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>{t('cancel')}</Button>
          {!!valid.length && <CopyButton t={t} label={t('copyRuleIds')} value={valid.join('\n')} />}
        </>
      }
    >
      <strong>{t('rulesActiveCount', { count: valid.length })}</strong>
      <p className={css.exportPath}>{t('rulesFileLocation', { path })}</p>
      <pre>{value}</pre>
      {excluded.map(({ id, reason }) => (
        <p key={id}>
          {t('excludedIds')} · {id} · {reason}
        </p>
      ))}
    </Modal>
  );
}
