import * as React from 'react';
import { Icon } from './Icon';
import { SplitButton } from './SplitButton';
import type { Translate } from './locale';

const actions = {
  pull: { label: 'pullAndParse', options: 'pullOptions', plain: 'yxPull', icon: 'download' },
  update: { label: 'updateAndParse', options: 'updateOptions', plain: 'yxUpdate', icon: 'refresh' },
  adopt: {
    label: 'solutionAdoptParse',
    options: 'saveOptions',
    plain: 'solutionAdopt',
    icon: 'save',
  },
  save: { label: 'saveAndParse', options: 'saveOptions', plain: 'save', icon: 'save' },
} as const;

export function RuleActionButton({
  t,
  kind,
  disabled,
  busyLabel,
  onAction,
}: {
  t: Translate;
  kind: keyof typeof actions;
  disabled: boolean;
  busyLabel?: string;
  onAction: (parse: boolean) => void;
}) {
  const action = actions[kind];
  return (
    <SplitButton
      label={t(action.label)}
      optionsLabel={t(action.options)}
      busyLabel={busyLabel}
      disabled={disabled}
      size={kind === 'save' || kind === 'adopt' ? 'sm' : 'md'}
      variant="primary"
      onPrimary={() => onAction(true)}
      onAlternative={() => onAction(false)}
      alternative={
        <>
          <Icon kind={action.icon} size={16} />
          {t(action.plain)}
        </>
      }
    />
  );
}
