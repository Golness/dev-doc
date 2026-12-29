import { SearchField } from './SearchField';
import { CopyButton } from './CopyButton';
import { displayPath } from './displayPath';
import { SourceTags } from './RuleSourceTags';
import * as React from 'react';
import { type RuleBasis, type RuleRow, type RuleSource } from '../shared/ruleBasis';
import { ruleDirectory } from '../shared/ruleCatalog';
import type { RulePage } from '../shared/applicableRules';
import type { Translate } from './locale';
import { Button } from './Controls';
import { Modal } from './Modal';
import css from './rules.module.css';

const direct: RuleSource[] = ['requirement', 'design'];
const channels = [
  'required',
  'scene',
  'direct',
  'semantic',
  'read',
  'unique',
  'confirmed',
  'pending',
  'negative',
] as const;
type Channel = (typeof channels)[number];
function belongs(row: RuleRow, key: Channel) {
  switch (key) {
    case 'direct':
      return row.sources.some((item) => direct.includes(item));
    case 'unique':
      return ['confirmed', 'pending', 'negative', 'unchecked'].includes(row.decision);
    case 'negative':
    case 'pending':
    case 'confirmed':
      return row.decision === key;
    default:
      return row.sources.includes(key);
  }
}
function DeclarationExample({ t }: { t: Translate }) {
  const [feedback, setFeedback] = React.useState('');
  const example = 'standards-project: my-project';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(example);
      setFeedback(t('basisCopied'));
    } catch {
      setFeedback(t('copyFailed'));
    }
  };
  return (
    <div className={css.example}>
      <code>{example}</code>
      <Button size="sm" variant="ghost" onClick={() => void copy()}>
        {t('basisCopy')}
      </Button>
      <small role="status">{feedback || t('basisExample')}</small>
    </div>
  );
}

function RunDetails({ basis, failed, t }: { basis: RuleBasis; failed: boolean; t: Translate }) {
  const stats = basis.stats;
  if (!stats) return null;
  const seconds = (ms: number) => (ms / 1000).toFixed(1);
  return (
    <div className={css.runDetails}>
      <strong>{t('basisElapsed', { time: seconds(stats.totalMs) })}</strong>
      <div>{t('basisDiscovery', { facts: stats.facts, scenes: stats.scenes })}</div>
      <div>{t('basisFacts', { count: stats.documents, read: stats.read })}</div>
      <div>
        {t('basisSearchRun', {
          count: stats.searches,
          topics: stats.topics,
          time: seconds(stats.searchMs),
        })}
      </div>
      <div>
        {t('basisMatch', {
          discovery: seconds(stats.discoveryMs),
          judgment: seconds(stats.judgmentMs),
        })}
      </div>
      {failed && <div>{t('basisActivity', { step: t('basisStep_' + stats.activity) })}</div>}
      <div>
        {t('basisUsage', {
          calls: stats.calls || '—',
          tokens: stats.tokens ?? '—',
          duplicates: stats.duplicates,
        })}
      </div>
    </div>
  );
}

export function ResolutionBasis({
  workspace,
  onSettings,
  basis,
  t,
  page,
  onRestore,
  disabled,
  onOpen,
}: {
  workspace: string;
  onSettings: () => void;
  basis: RuleBasis;
  t: Translate;
  page: RulePage;
  onRestore: (id: string) => void;
  disabled: boolean;
  onOpen: (path: string, anchor?: string) => void;
}) {
  const [dialog, setDialog] = React.useState<'rows'>();
  const [channel, setChannel] = React.useState<Channel>();
  const [search, setSearch] = React.useState('');
  const close = () => setDialog(undefined);
  const show = (filter?: Channel) => {
    setChannel(filter);
    setSearch('');
    setDialog('rows');
  };
  const found =
    dialog === 'rows'
      ? basis.rows.filter(
          (row) =>
            (!channel || belongs(row, channel)) &&
            row.id.toLowerCase().includes(search.trim().toLowerCase()),
        )
      : [];
  const directory = React.useMemo(
    () => (dialog ? ruleDirectory(page.snapshot?.files ?? []) : undefined),
    [dialog, page.snapshot],
  );
  const restore = (id: string) => (
    <Button
      size="sm"
      disabled={disabled}
      onClick={() => {
        close();
        onRestore(id);
      }}
    >
      {t('basisRestore')}
    </Button>
  );
  return (
    <>
      <div className={css.basisGrid}>
        <section>
          <div className={css.basisHeading}>
            <strong>{t('basisScope')}</strong>
            {basis.origin && <small>{t('basisOrigin' + basis.origin)}</small>}
          </div>
          {basis.project && <code>{basis.project}</code>}
          {basis.problem && (
            <>
              <p>{t('basisProblem' + basis.problem)}</p>
              {['missing', 'unsupported', 'invalid', 'inactive'].includes(basis.problem) ? (
                <Button size="sm" onClick={onSettings}>
                  {t('openOvSettings')}
                </Button>
              ) : (
                workspace && (
                  <CopyButton
                    t={t}
                    value={displayPath(workspace, 'AGENTS.md')}
                    label={t('copyDeclarationPath')}
                  />
                )
              )}
              {['malformed', 'duplicate', 'unknown', 'unregistered', 'ambiguous'].includes(
                basis.problem,
              ) && <DeclarationExample t={t} />}
            </>
          )}
          {basis.entries.map((entry) => (
            <div key={entry} className={css.basisHeading}>
              {entry.startsWith('projects/') && <span>{entry}/REQUIRED.md</span>}
              <Button
                shape="link"
                variant="ghost"
                size="sm"
                tone="business"
                onClick={() => onOpen(entry + '/REQUIRED.md')}
              >
                {entry.startsWith('projects/') ? t('basisEntry') : entry + '/REQUIRED.md'}
              </Button>
            </div>
          ))}
          {!basis.run &&
            basis.rows.map((row) => (
              <div key={row.id} className={css.basisHeading}>
                <code className={css.ruleId}>{row.id}</code>
                {restore(row.id)}
              </div>
            ))}
        </section>
        <section>
          <div className={css.basisHeading}>
            <strong>{t('basisRecall')}</strong>
            {basis.run && (
              <Button shape="link" variant="ghost" size="sm" tone="business" onClick={() => show()}>
                {t('viewBasisDetails')}
              </Button>
            )}
          </div>
          {basis.run ? (
            <>
              <div className={css.stats}>
                {channels.map((key) => (
                  <Button size="sm" variant="ghost" key={key} onClick={() => show(key)}>
                    {t('ruleSource' + key)}
                    <b>{basis.rows.filter((row) => belongs(row, key)).length}</b>
                  </Button>
                ))}
              </div>
              <small>{t('basisCounts')}</small>
              <RunDetails basis={basis} failed={page.warning === 'fallback'} t={t} />
            </>
          ) : (
            <small>{t(page.displayUnavailable ? 'rulesBasisUnavailable' : 'basisEmpty')}</small>
          )}
        </section>
      </div>
      {dialog === 'rows' && (
        <Modal
          title={
            t('basisDetails') +
            (channel ? ' · ' + t('ruleSource' + channel) : '') +
            ' (' +
            found.length +
            ')'
          }
          t={t}
          onClose={close}
        >
          <SearchField
            inline
            type="search"
            initialFocus
            value={search}
            onChange={setSearch}
            label={t('basisSearch')}
            clearLabel={t('clearSearch')}
          />
          <div className={css.basisRows}>
            {found.map((row) => {
              const path = directory?.get(row.id)?.path;
              const hit = page.evidence.find((item) => item.id === row.id);
              return (
                <div key={row.id}>
                  <div className={css.basisHeading}>
                    <code className={css.ruleId}>{row.id}</code>
                    <span>{t('ruleDecision' + row.decision)}</span>
                  </div>
                  <SourceTags row={row} t={t} />
                  {row.category && <div>{t('ruleRejection' + row.category)}</div>}
                  {row.manuallyExcluded && <small>{t('ruleDecisionexcluded')}</small>}
                  {row.when && (
                    <div>
                      {t('basisWhen')} · {row.when}
                    </div>
                  )}
                  {hit && (
                    <p>
                      {hit.quote}
                      <br />
                      {hit.reason}
                    </p>
                  )}
                  <div className={css.basisHeading}>
                    <small>
                      {t(page.selected.includes(row.id) ? 'basisLinked' : 'basisUnlinked')}
                    </small>
                    {path && (
                      <Button
                        shape="link"
                        size="sm"
                        variant="ghost"
                        tone="business"
                        onClick={() => {
                          close();
                          onOpen(path, row.id.toLowerCase());
                        }}
                      >
                        {t('basisRule')}
                      </Button>
                    )}
                    {row.decision === 'excluded' &&
                      row.sources.includes('required') &&
                      restore(row.id)}
                  </div>
                </div>
              );
            })}
            {!found.length && <p>{t('rulesNoMatch')}</p>}
          </div>
        </Modal>
      )}
    </>
  );
}
