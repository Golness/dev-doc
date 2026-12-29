import { Modal } from './Modal';
import * as React from 'react';
import { useId, useState } from 'react';
import type { CreationContext, Snapshot, Workspace } from '../shared/workspace';
import type { Translate } from './locale';
import { Icon } from './Icon';
import { Picker } from './Picker';
import { Button } from './Controls';
import css from './ui.module.css';

export function WorkspaceHeader({
  branchState: { branch, branchError, matched, refreshBranch },
  t,
  workspace,
  snapshot,
  opened,
  controls,
  locateButton,
  writingButton,
  pickerOpen,
  selected,
  locked,
  disabled,
  onCreate,
  onManageTabs,
  onOpen,
  onSelect,
  onDismissPicker,
}: {
  branchState: {
    branch?: Pick<CreationContext, 'branch' | 'repository' | 'developer' | 'existingDirectory'>;
    matched: string;
    branchError: string;
    refreshBranch: () => void;
  };
  t: Translate;
  workspace: Workspace;
  snapshot?: Snapshot;
  opened: readonly { workspaceId: string; root: string; project: string; directory: string }[];
  controls: React.ReactNode;
  locateButton?: React.ReactNode;
  writingButton?: React.ReactNode;
  pickerOpen: boolean;
  selected: string;
  locked: boolean;
  disabled: boolean;
  onCreate: () => void;
  onManageTabs: () => void;
  onOpen: () => void;
  onDismissPicker?: () => void;
  onSelect: (path: string) => void;
}) {
  const directoryId = useId();
  const [details, setDetails] = useState(false);
  const gitTrigger = React.useRef<HTMLButtonElement>(null);
  const sameDirectory = !!selected && selected === matched;
  const currentTabs = opened.filter(
    (tab) =>
      tab.workspaceId === workspace.id &&
      tab.root === workspace.path &&
      tab.project === snapshot?.projectPath,
  );
  const directories = [...(snapshot?.directories ?? [])].sort((a, b) => {
    if (a.path === b.path) return 0;
    if (a.path === matched) return -1;
    if (b.path === matched) return 1;
    const dated = (name: string) => /^\d{4}-\d\d-\d\d-/.test(name);
    return dated(a.name)
      ? dated(b.name)
        ? b.name.localeCompare(a.name)
        : -1
      : dated(b.name)
        ? 1
        : a.name.localeCompare(b.name);
  });
  const branchName =
    branch?.branch ??
    (branchError
      ? t('unavailable')
      : branch
        ? t(branch.repository ? 'detached' : 'noGit')
        : t('loading'));
  return (
    <div className={css.toolbar}>
      {controls}
      <div className={`${css.field} ${css.directory}`}>
        <label htmlFor={directoryId}>{t('directory')}</label>
        <div className={css.controlRow}>
          <Picker
            onCancel={onDismissPicker}
            opened={pickerOpen}
            id={directoryId}
            label={t('directory')}
            placeholder={t('chooseDirectory')}
            t={t}
            filters={[
              {
                label: t('deskMine'),
                empty: branch?.developer ? undefined : t('deskMineEmpty'),
                values: directories
                  .filter(
                    (item) => !!branch?.developer && item.path.split('/')[0] === branch.developer,
                  )
                  .map((item) => item.path),
              },
              { label: t('deskTabs'), values: currentTabs.map((item) => item.directory) },
            ]}
            extra={(close) => (
              <Button
                size="sm"
                variant="ghost"
                tone="business"
                onClick={() => {
                  close();
                  onCreate();
                }}
                disabled={disabled || locked}
              >
                <Icon kind="plus" size={14} />
                {t('deskNew')}
              </Button>
            )}
            options={
              directories.map(({ path, name }) => {
                const parsed = /^(\d{4}-\d\d-\d\d)-(.+)$/.exec(name);
                const meta = [
                  parsed && path.split('/')[0],
                  parsed?.[1],
                  path === matched && t('matchedFolder'),
                  currentTabs.some((tab) => tab.directory === path) && t('openMark'),
                ]
                  .filter(Boolean)
                  .join(' · ');
                return {
                  value: path,
                  label: parsed?.[2] ?? name,
                  title: path === name && !parsed ? undefined : path,
                  detail: meta,
                };
              }) ?? []
            }
            value={selected}
            disabled={locked || disabled || !snapshot}
            onChange={onSelect}
          />
          <Button
            size="sm"
            iconOnly
            tooltip={t('open')}
            aria-label={t('open')}
            disabled={disabled || locked || !selected}
            onClick={onOpen}
          >
            <Icon kind="open" size={16} />
          </Button>
        </div>
      </div>
      <div className={css.trailing}>
        {writingButton}
        <Button
          variant="ghost"
          size="sm"
          className={css.git}
          ref={gitTrigger}
          aria-expanded={details}
          onClick={() => setDetails(true)}
          aria-haspopup="dialog"
          tooltip={[
            t('gitStatus'),
            branchError || branch?.branch,
            matched,
            !sameDirectory && selected,
          ]
            .filter(Boolean)
            .join(' · ')}
          aria-label={t('gitStatus')}
          data-match={selected && branch ? (matched === selected ? 'yes' : 'no') : undefined}
        >
          <Icon kind="branch" size={16} />
          <span>{branchName}</span>
        </Button>
        {locateButton}
        {details && (
          <Modal
            title={t('gitStatus')}
            size="compact"
            anchor={gitTrigger}
            t={t}
            onClose={() => setDetails(false)}
            footer={
              <>
                <Button onClick={refreshBranch}>
                  <Icon kind="refresh" size={16} />
                  {t('refreshGit')}
                </Button>
                {matched && matched !== selected && (
                  <Button
                    variant="primary"
                    disabled={
                      disabled || locked || !directories.some((item) => item.path === matched)
                    }
                    onClick={() => {
                      setDetails(false);
                      onSelect(matched);
                    }}
                  >
                    {t('deskOpen')}
                  </Button>
                )}
              </>
            }
          >
            <dl className={css.branchDetails}>
              <dt>{t('workspace')}</dt>
              <dd>{workspace.title}</dd>
              <dt>{t('currentBranch')}</dt>
              <dd>{branchName}</dd>
              <dt>{t('deskBranchDir')}</dt>
              <dd>
                {matched || '—'}
                {sameDirectory && <small> · {t('deskSelectedDirectory')}</small>}
              </dd>
              {!sameDirectory && (
                <>
                  <dt>{t('directory')}</dt>
                  <dd>{selected || '—'}</dd>
                </>
              )}
            </dl>
            {branchError && <p role="alert">{branchError}</p>}
            {branch && selected && selected !== matched && (
              <p role="status">{t('deskBranchWrong')}</p>
            )}
          </Modal>
        )}
        {opened.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('deskTabs')}
            tooltip={t('deskTabs')}
            aria-haspopup="dialog"
            disabled={locked}
            onClick={onManageTabs}
          >
            <Icon kind="list" size={16} />
            <span className={css.openedLabel}>{t('openMark')}</span>
            {opened.length}
          </Button>
        )}
      </div>
    </div>
  );
}
