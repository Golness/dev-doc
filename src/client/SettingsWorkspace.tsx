import * as React from 'react';
import type { Api } from './api';
import { Modal } from './Modal';
import css from './settings.module.css';
import { Button } from './Controls';
import { SettingsScope, type SettingsTab } from './SettingsTabs';
import type { Workspace, Snapshot } from '../shared/workspace';
import type { Translate } from './locale';
import { OpenVikingSettings } from './OpenVikingSettings';
import { SkillSettings } from './SkillSettings';
import { SettingsPanel } from './SettingsPanel';
import { PromptSettings, type PromptDraft } from './PromptSettings';
import { YunxiaoSettings } from './YunxiaoSettings';
export function SettingsWorkspace({
  workspace,
  pendingSwitch,
  api,
  t,
  settingsTab,
  setSettingsTab,
  onCloseSettings,
  applySettingsSnapshot,
}: {
  workspace: Workspace;
  pendingSwitch?: { title: string; resolve: (confirmed: boolean) => void };
  api: Api;
  t: Translate;
  settingsTab: SettingsTab;
  setSettingsTab: (tab: SettingsTab) => void;
  onCloseSettings: () => void;
  applySettingsSnapshot: (snapshot: Snapshot, reset?: boolean) => void;
}) {
  const [unsaved, setUnsaved] = React.useState<string[]>([]);
  const [initialSkill, setInitialSkill] = React.useState<{ name: string }>();
  const [promptDraft, setPromptDraft] = React.useState<PromptDraft>();
  const [changed, setChanged] = React.useState<ReadonlySet<SettingsTab>>(() => new Set());
  const [confirm, setConfirm] = React.useState(false);
  const mark = React.useCallback((tab: SettingsTab, dirty: boolean) => {
    setChanged((current) => {
      if (current.has(tab) === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(tab);
      else next.delete(tab);
      return next;
    });
  }, []);
  const scope = React.useMemo(
    () => ({ changed, mark, close: () => (changed.size ? setConfirm(true) : onCloseSettings()) }),
    [changed, mark, onCloseSettings],
  );
  function dismiss() {
    setConfirm(false);
    pendingSwitch?.resolve(false);
  }
  function page(tab: SettingsTab, child: React.ReactElement) {
    const active = settingsTab === tab;
    return active || changed.has(tab) ? (
      <div key={tab} hidden={!active} style={{ display: active ? 'contents' : 'none' }}>
        {child}
      </div>
    ) : null;
  }
  return (
    <SettingsScope.Provider value={scope}>
      {page(
        'skillSettings',
        <SkillSettings
          onDirty={setUnsaved}
          key={workspace.id}
          initial={initialSkill}
          workspace={workspace}
          api={api}
          t={t}
          onChange={setSettingsTab}
          onClose={onCloseSettings}
        />,
      )}
      {page(
        'prompt',
        <PromptSettings
          workspace={workspace}
          api={api}
          t={t}
          onSkill={(name) => {
            setInitialSkill({ name });
            setSettingsTab('skillSettings');
          }}
          draft={promptDraft}
          setDraft={setPromptDraft}
          onChange={setSettingsTab}
          onClose={onCloseSettings}
        />,
      )}
      {page(
        'yunxiao',
        <YunxiaoSettings
          workspace={workspace}
          onChange={setSettingsTab}
          onClose={onCloseSettings}
          t={t}
        />,
      )}
      {page(
        'openViking',
        <OpenVikingSettings
          onChange={setSettingsTab}
          workspaceId={workspace.id}
          workspaceTitle={workspace.title}
          t={t}
          onClose={onCloseSettings}
        />,
      )}
      {page(
        'basic',
        <SettingsPanel
          onChange={setSettingsTab}
          api={api}
          workspaceId={workspace.id}
          t={t}
          workspaceTitle={workspace.title}
          workspacePath={workspace.path}
          onSnapshot={applySettingsSnapshot}
          onClose={onCloseSettings}
        />,
      )}
      {(confirm || pendingSwitch) && (
        <Modal
          size="compact"
          showCancel
          title={t('discardSettings')}
          onClose={dismiss}
          t={t}
          footer={
            <Button
              tone="danger"
              onClick={() => (pendingSwitch ? pendingSwitch.resolve(true) : onCloseSettings())}
            >
              {t('discardChanges')}
            </Button>
          }
        >
          {pendingSwitch && (
            <strong>{t('switchWorkspaceTarget', { name: pendingSwitch.title })}</strong>
          )}
          <p>{t('discardSettingsHint')}</p>
          {changed.has('skillSettings') && (
            <ul>
              {unsaved.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          )}
          <div className={css.promptRow}>
            {[...changed].map((tab) => (
              <Button
                key={tab}
                onClick={() => {
                  dismiss();
                  setSettingsTab(tab);
                }}
              >
                {t(tab === 'openViking' ? 'ovTitle' : tab)}
              </Button>
            ))}
          </div>
        </Modal>
      )}
    </SettingsScope.Provider>
  );
}
