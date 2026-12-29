import * as React from 'react';
import { Button } from './Controls';
import { Select } from './Select';
import { stages, isStage, type Stage } from './workTabs';
import type { Translate } from './locale';
import css from './delivery.module.css';

export const stageTitles = {
  requirement: 'rulesDoc',
  rules: 'rulesTab',
  solution: 'writingDesign',
  taskPlan: 'planTab',
  coding: 'stageCoding',
  delivery: 'stageDelivery',
} as const;

export function StageNavigation({
  stage,
  onStage,
  t,
  disabled,
  children,
}: React.PropsWithChildren<{
  stage: Stage;
  onStage: (value: Stage) => void;
  t: Translate;
  disabled: boolean;
}>) {
  return (
    <nav className={css.stages} aria-label={t('requirement')}>
      <div className={css.full}>
        {stages.map((value, index) => (
          <Button
            key={value}
            variant="ghost"
            disabled={disabled}
            aria-pressed={stage === value}
            onClick={() => onStage(value)}
          >
            <span aria-hidden="true">{index + 1}</span>
            {t(stageTitles[value])}
          </Button>
        ))}
        {children && <div className={css.pin}>{children}</div>}
      </div>
      <div className={css.compact}>
        <Select
          id={React.useId()}
          t={t}
          label={t('stageLabel')}
          placeholder={t('stageLabel')}
          disabled={disabled}
          options={stages.map((value, i) => ({
            value,
            label: i + 1 + ' · ' + t(stageTitles[value]),
          }))}
          value={stage}
          onChange={(value) => {
            if (isStage(value)) onStage(value);
          }}
        />
      </div>
    </nav>
  );
}
