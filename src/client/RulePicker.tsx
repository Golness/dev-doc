import { SearchField } from './SearchField';
import { RulePreview } from './RulePreview';
import { matches } from './ruleSearch';
import { PaneDivider } from './PaneDivider';
import { StateGuide } from './StateGuide';
import * as React from 'react';
import type { Rule } from '../shared/ruleCatalog';
import type { Translate } from './locale';
import { Modal } from './Modal';
import { Button, Checkbox } from './Controls';
import { FileTree, tree } from './FileTree';
import css from './rules.module.css';

export function RulePicker({
  t,
  rules,
  selected,
  review,
  onClose,
  onApply,
}: {
  t: Translate;
  rules: Rule[];
  selected: string[];
  review: boolean;
  onClose: () => void;
  onApply: (ids: string[]) => void;
}) {
  const [width, setWidth] = React.useState(220);
  const id = React.useId();
  const [query, setQuery] = React.useState('');
  const [active, setActive] = React.useState('');
  const [picked, setPicked] = React.useState<string[]>([]);
  const search = query.trim().toLowerCase();
  const found = rules.filter(
    (rule) => rule.id.toLowerCase().includes(search) || matches(rule, search),
  );
  const paths = [...new Set(found.map((rule) => rule.path))].map((path) => ({ path }));
  const visible = found.filter((rule) => !active || active === rule.path);
  return (
    <Modal
      size="widePicker"
      title={t(review ? 'rulesCandidates' : 'rulesAdd')}
      t={t}
      onClose={onClose}
      footer={
        <>
          <span role="status">{t('rulesSelected', { count: picked.length })}</span>
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" disabled={!picked.length} onClick={() => onApply(picked)}>
            {t(review ? 'rulesAccept' : 'rulesApply')}
          </Button>
        </>
      }
    >
      <SearchField
        inline
        type="search"
        initialFocus
        value={query}
        onChange={(value) => {
          setQuery(value);
          setActive('');
        }}
        label={t('rulesSearch')}
        clearLabel={t('clearSearch')}
      />
      <div
        style={{ '--directory-width': width + 'px' } as React.CSSProperties}
        className={css.picker}
        data-empty={!found.length}
      >
        {found.length > 0 && (
          <div id={id}>
            <Button
              variant="ghost"
              shape="row"
              aria-pressed={!active}
              onClick={() => setActive('')}
            >
              {t('rulesAll')} · {found.length}
            </Button>
            <FileTree
              key={search}
              node={tree(paths)}
              expanded={!!search}
              active={active}
              onSelect={setActive}
              renderRow={({ path }) => <span>{path.split('/').at(-1)}</span>}
            />
          </div>
        )}
        {!!found.length && (
          <PaneDivider
            className={css.divider}
            min={180}
            max={360}
            step={10}
            width={width}
            onChange={setWidth}
            label={t('resizeFiles')}
            controls={id}
          />
        )}
        <div key={active + search}>
          {visible.map((rule) => {
            const exists = selected.includes(rule.id);
            return (
              <div key={rule.id}>
                <label className={css.option}>
                  <Checkbox
                    disabled={exists}
                    checked={exists || picked.includes(rule.id)}
                    onChange={(e) =>
                      setPicked(
                        e.target.checked
                          ? [...picked, rule.id]
                          : picked.filter((id) => id !== rule.id),
                      )
                    }
                  />
                  <span>
                    <code className={css.ruleId}>{rule.id}</code>
                    <strong>{rule.title}</strong>
                    <small>
                      {review && t('rulesModel')}
                      {review ? ' · ' : ''}
                      {rule.path}
                    </small>
                    {review && <small>{rule.body}</small>}
                  </span>
                  {exists && <small>{t('rulesExists')}</small>}
                </label>
                {!review && <RulePreview rule={rule} t={t} />}
              </div>
            );
          })}
          {!visible.length && (
            <StateGuide kind="search" title={t('rulesNoMatch')}>
              {search && (
                <Button
                  onClick={() => {
                    setActive('');
                    setQuery('');
                  }}
                >
                  {t('clearFilters')}
                </Button>
              )}
            </StateGuide>
          )}
        </div>
      </div>
    </Modal>
  );
}
