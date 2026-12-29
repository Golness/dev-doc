import type { BranchKind } from '../shared/branch';
import { useWorkspaceBranch } from './useWorkspaceBranch';
import { SettingsWorkspace } from './SettingsWorkspace';
import { StandardsView } from './StandardsView';
import { PathChange } from './PathChange';
import { isStage } from './workTabs';
import type { WorkTab, Page } from './workTabs';
import type { CreationContext, CreatedDirectory } from '../shared/workspace';
import { Skeleton, StateGuide } from './StateGuide';
import { DocumentDrafts } from './drafts';
import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Snapshot, Workspace } from '../shared/workspace';
import type { Api } from './api';
import type { Translate } from './locale';
import { errorText } from './errors';
import { Icon } from './Icon';
import { Notification, type NotificationNotice } from './Notification';
import { WorkspaceHeader } from './WorkspaceHeader';
import { Button } from './Controls';
import css from './ui.module.css';
import { DEFAULT_PROJECT_PATH } from '../shared/workspace';
import { FilesView } from './FilesView';
import { RequirementView } from './RequirementView';
import type { SettingsTab } from './SettingsTabs';
import { WritingDocument } from './WritingDocument';
import type { WritingType } from '../shared/documentNames';
import { CreateForm } from './CreateForm';
import { ProjectPathForm } from './ProjectPathForm';
export interface Navigation {
  previousWorkspace?: string;
  workspaceId: string;
  context: CreationContext;
  mode: 'select' | 'create';
  intent: 'locate' | 'create';
  createBranch: boolean;
  writeAfterCreate?: boolean;
  initialBranchKind?: BranchKind;
  token: number;
}

export function WorkspaceView({
  onOpen,
  pendingSwitch,
  opened,
  onManageTabs,
  activeTab,
  tabBar,
  onSelectDirectory,
  onLocate,
  onCreate,
  workspaces,
  onCreatedIn,
  drafts,
  workspace,
  api,
  t,
  controls,
  locateButton,
  writingButton,
  navigation,
  onCloseCreation,
  showRequirement,
  showStandards,
  showWriting,
  onCloseDocument,
  showFiles,
  showSettings,
  onCloseSettings,
  onOpenSettings,
  navigationLocked,
  onSnapshotChange,
  directoryScope,
  onDirectoryChange,
  onProgressChange,
}: {
  onOpen: (path?: string) => void;
  pendingSwitch?: React.ComponentProps<typeof SettingsWorkspace>['pendingSwitch'];
  opened: WorkTab[];
  onManageTabs: () => void;
  activeTab?: WorkTab;
  tabBar: React.ReactNode;
  onProgressChange: () => void;
  onSelectDirectory: (
    project: string,
    directory: string,
    page?: Page,
    type?: WritingType,
    sourcePath?: string,
  ) => void;
  onLocate: () => void;
  onCreate: (writeAfterCreate?: boolean) => void;
  workspaces: Workspace[];
  onCreatedIn: (workspace: Workspace, project: string, directory: string, write?: boolean) => void;
  directoryScope: string;
  onDirectoryChange: (scope: string, directory: string) => void;
  drafts: DocumentDrafts;
  onSnapshotChange: (scope: string, snapshot: Snapshot | undefined) => void;
  navigationLocked: boolean;
  workspace: Workspace;
  api: Api;
  t: Translate;
  controls: (editPath: () => void, project: string) => React.ReactNode;
  locateButton?: React.ReactNode;
  writingButton?: React.ReactNode;
  navigation?: Navigation;
  onCloseCreation: () => void;
  onCloseSettings: () => void;
  onOpenSettings: () => void;
  showSettings: boolean;
  showRequirement: boolean;
  showStandards: boolean;
  showWriting: boolean;
  onCloseDocument: () => void;
  showFiles: boolean;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    onSnapshotChange(`${workspace.id}:${workspace.path}`, snapshot);
  }, [workspace.id, workspace.path, snapshot, onSnapshotChange]);
  const [draft, setDraft] = useState(DEFAULT_PROJECT_PATH);
  const [editing, setEditing] = useState(false);
  const [confirmPath, setConfirmPath] = useState(false);
  const matches =
    activeTab &&
    activeTab.workspaceId === workspace.id &&
    activeTab.root === workspace.path &&
    activeTab.project === snapshot?.projectPath;
  const selected =
    matches && snapshot?.directories.some((item) => item.path === activeTab.directory)
      ? activeTab.directory
      : '';
  const setSelected = (path: string) =>
    onSelectDirectory(snapshot?.projectPath ?? DEFAULT_PROJECT_PATH, path);
  const branchState = useWorkspaceBranch(api, workspace.id, snapshot, t);
  const { matched } = branchState;
  useEffect(() => {
    onDirectoryChange(
      directoryScope,
      snapshot?.directories.some((item) => item.path === selected) ? selected : '',
    );
  }, [directoryScope, selected, snapshot, onDirectoryChange]);
  const saved = () => {
    onProgressChange();
    setNotice({ tone: 'success', text: t('documentSaved') });
  };
  const [picker, setPicker] = useState<'manual' | 'select' | 'take'>();
  const [intake, setIntake] = useState<{ directory: string; mode: 'take' | 'auto' }>();
  const manual = picker === 'manual';
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [retryCreated, setRetryCreated] = useState<{
    result: CreatedDirectory;
    project: string;
    write?: boolean;
  }>();
  const [notice, setNotice] = useState<NotificationNotice | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('basic');
  const creation = navigation?.mode === 'create' ? navigation : undefined;
  const readVersion = useRef(0);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const version = ++readVersion.current;
    void api
      .inspect(workspace.id, controller.signal)
      .then((value) => {
        if (controller.signal.aborted || version !== readVersion.current) {
          return;
        }
        setSnapshot(value);
        setDraft(value.projectPath);
      })
      .catch((cause) => {
        if (!controller.signal.aborted && version === readVersion.current) {
          setError(errorText(cause, t));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && version === readVersion.current) {
          setBusy(false);
        }
      });
    return () => controller.abort();
  }, [workspace.id, api, t]);
  useEffect(() => {
    if (!navigation || navigation.workspaceId !== workspace.id) return;
    // A navigation snapshot supersedes an initial read that may still be in flight.
    readVersion.current++;
    setRetryCreated(undefined);
    setSnapshot(navigation.context.snapshot);
    setDraft(navigation.context.snapshot.projectPath);

    setBusy(false);
    setEditing(false);
    setError('');
    setNotice(
      navigation.mode === 'select'
        ? {
            tone: 'success',
            text: navigation.previousWorkspace
              ? t('locateFromOther', { from: navigation.previousWorkspace, to: workspace.title })
              : t('located'),
          }
        : null,
    );
  }, [navigation, t, workspace.id, workspace.title]);
  async function created(result: CreatedDirectory, project: string, write?: boolean) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    const version = ++readVersion.current;
    setBusy(true);
    setError('');
    setRetryCreated(undefined);
    onCloseCreation();
    try {
      const value = await api.inspect(workspace.id, signal);
      if (signal.aborted || version !== readVersion.current) return;
      if (
        value.projectPath !== project ||
        !value.directories.some((item) => item.path === result.directory)
      ) {
        setRetryCreated({ result, project, write });
        setNotice(null);
        return;
      }
      setSnapshot(value);
      onCreatedIn(workspace, project, result.directory, write);
      setNotice({ tone: 'success', text: t('created') });
    } catch {
      // Retry only the read. Never replay the successful create or invent an entry in the listing.
      if (!signal.aborted && version === readVersion.current) {
        setRetryCreated({ result, project, write });
        setNotice(null);
      }
    } finally {
      if (!signal.aborted && version === readVersion.current) setBusy(false);
    }
  }
  const closeEditing = () => {
    setDraft(snapshot?.projectPath ?? DEFAULT_PROJECT_PATH);
    setEditing(false);
    setError('');
  };
  async function save() {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice(null);
    try {
      const value = await api.save(workspace.id, draft, signal);
      if (signal.aborted) {
        return;
      }
      setSnapshot(value);
      setDraft(value.projectPath);
      setSelected('');
      setEditing(false);
    } catch (cause) {
      if (!signal.aborted) {
        setError(errorText(cause, t));
      }
    } finally {
      if (!signal.aborted) {
        setBusy(false);
      }
    }
  }
  const clearTarget = useRef(() => setSelected(''));
  clearTarget.current = () => setSelected('');
  const applySettingsSnapshot = useCallback((value: Snapshot, resetDirectory = false) => {
    readVersion.current++;
    setSnapshot(value);
    setDraft(value.projectPath);
    setBusy(false);
    if (resetDirectory) clearTarget.current();
  }, []);
  const toolbar = (
    <>
      <WorkspaceHeader
        branchState={branchState}
        locateButton={locateButton}
        writingButton={writingButton}
        onDismissPicker={() => setPicker(undefined)}
        t={t}
        workspace={workspace}
        snapshot={snapshot}
        opened={opened}
        pickerOpen={!!picker}
        selected={selected}
        locked={navigationLocked}
        disabled={busy || editing || showSettings}
        onCreate={() => {
          setPicker(undefined);
          onCreate(manual);
        }}
        onManageTabs={onManageTabs}
        onOpen={() => onOpen()}
        controls={controls(() => {
          onCloseCreation();
          setDraft(snapshot?.projectPath ?? DEFAULT_PROJECT_PATH);
          setError('');
          setEditing(true);
        }, snapshot?.projectPath ?? DEFAULT_PROJECT_PATH)}
        onSelect={(value) => {
          setPicker(undefined);
          if (picker === 'take' && snapshot) {
            setIntake({ directory: value, mode: 'take' });
            onSelectDirectory(snapshot.projectPath, value, 'requirement');
          } else if (manual && snapshot) {
            onSelectDirectory(snapshot.projectPath, value, 'writing', 'requirement');
          } else setSelected(value);
          onCloseCreation();
          setNotice(null);
        }}
      />
      {tabBar}
      {retryCreated && (
        <div className={css.inlineFeedback} role="alert">
          <span>{t('CREATED_REFRESH_FAILED')}</span>
          <strong>
            {retryCreated.project}/{retryCreated.result.directory}
          </strong>
          <Button
            disabled={busy || navigationLocked}
            size="sm"
            onClick={() =>
              void created(retryCreated.result, retryCreated.project, retryCreated.write)
            }
          >
            {t('refresh')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRetryCreated(undefined)}>
            {t('close')}
          </Button>
        </div>
      )}
    </>
  );
  const dialog = creation ? (
    <CreateForm
      key={creation.token}
      context={creation.context}
      intent={creation.intent}
      initialCreateBranch={creation.createBranch}
      initialBranchKind={creation.initialBranchKind}
      workspaceId={creation.workspaceId}
      api={api}
      t={t}
      onClose={onCloseCreation}
      workspaces={workspaces}
      onCreated={async (result, id, project) => {
        const target = workspaces.find((item) => item.id === id);
        if (target && id !== workspace.id) {
          onCreatedIn(
            target,
            project,
            result.directory,
            !result.directory.startsWith('trace:') && creation.writeAfterCreate,
          );
          return;
        }
        if (result.directory.startsWith('trace:'))
          setIntake({ directory: result.directory, mode: 'auto' });
        await created(
          result,
          project,
          !result.directory.startsWith('trace:') && creation.writeAfterCreate,
        );
      }}
      onExisting={(context, id) => {
        const target = workspaces.find((item) => item.id === id);
        if (target && id !== workspace.id && context.existingDirectory) {
          onCreatedIn(
            target,
            context.snapshot.projectPath,
            context.existingDirectory,
            creation.writeAfterCreate,
          );
          return;
        }
        readVersion.current++;
        setSnapshot(context.snapshot);
        onSelectDirectory(
          context.snapshot.projectPath,
          context.existingDirectory ?? '',
          creation.writeAfterCreate ? 'writing' : undefined,
          creation.writeAfterCreate ? 'requirement' : undefined,
        );
        onCloseCreation();
        setNotice({ tone: 'success', text: t('located') });
      }}
    />
  ) : null;
  if (showStandards) {
    return (
      <>
        {toolbar}
        {dialog}
        <StandardsView
          t={t}
          onClose={onCloseDocument}
          onSettings={() => {
            setSettingsTab('openViking');
            onOpenSettings();
          }}
        />
      </>
    );
  }
  if (showSettings) {
    return (
      <>
        {toolbar}
        {dialog}
        <SettingsWorkspace
          pendingSwitch={pendingSwitch}
          workspace={workspace}
          api={api}
          t={t}
          settingsTab={settingsTab}
          setSettingsTab={setSettingsTab}
          onCloseSettings={onCloseSettings}
          applySettingsSnapshot={applySettingsSnapshot}
        />
      </>
    );
  }
  let emptyTitle = 'DevDoc';
  if (selected) {
    emptyTitle = t('selected');
  }
  let emptyDescription = '';
  if (!selected && snapshot) {
    if (!snapshot.exists) {
      emptyDescription = t('missing');
    } else if (snapshot.directories.length === 0) {
      emptyDescription = t('noDirectory');
    } else {
      emptyDescription = t('ready');
    }
  }
  return (
    <>
      {toolbar}
      {editing && confirmPath && snapshot && (
        <PathChange
          t={t}
          title={workspace.title}
          from={snapshot.projectPath}
          to={draft}
          cancel={() => setConfirmPath(false)}
          apply={() => {
            setConfirmPath(false);
            void save();
          }}
        />
      )}
      {editing && !confirmPath && (
        <ProjectPathForm
          root={workspace.path}
          list={api.listDirectories}
          value={draft}
          error={error}
          busy={busy}
          locked={navigationLocked}
          t={t}
          onChange={setDraft}
          onClose={closeEditing}
          onSave={() => {
            if (snapshot && snapshot.projectPath !== draft.trim()) setConfirmPath(true);
            else closeEditing();
          }}
        />
      )}
      {error && !editing && (
        <p className={css.message} role="alert">
          {error}
        </p>
      )}
      <Notification notice={notice} onDismiss={setNotice} />
      {dialog}
      {showRequirement && snapshot && (!activeTab || selected) ? (
        <RequirementView
          sourcePath={matches ? activeTab.requirementPath : undefined}
          stage={isStage(activeTab?.page) ? activeTab.page : 'requirement'}
          onStage={(stage) => onSelectDirectory(snapshot.projectPath, selected, stage)}
          editingDesign={matches && activeTab.editingDesign}
          onWriteDesign={(path) =>
            onSelectDirectory(snapshot.projectPath, selected, 'solution', 'design', path)
          }
          renderLibrary={(initial, close) => (
            <StandardsView
              initial={initial}
              t={t}
              onClose={close}
              onSettings={() => {
                setSettingsTab('openViking');
                onOpenSettings();
              }}
            />
          )}
          onOpenDirectory={onOpen}
          positions={matches ? activeTab.positions : undefined}
          key={JSON.stringify([
            workspace.id,
            workspace.path,
            snapshot?.projectPath,
            selected,
            activeTab?.revision,
            activeTab?.requirementPath,
          ])}
          directory={snapshot?.directories.some((item) => item.path === selected) ? selected : ''}
          projectPath={snapshot?.projectPath ?? DEFAULT_PROJECT_PATH}
          locked={navigationLocked}
          workspace={workspace}
          api={api}
          t={t}
          drafts={drafts}
          onClose={onCloseDocument}
          onManual={() => {
            if (selected)
              onSelectDirectory(snapshot.projectPath, selected, 'writing', 'requirement');
            else if (matched)
              onSelectDirectory(snapshot.projectPath, matched, 'writing', 'requirement');
            else if (snapshot.directories.length) {
              setPicker('manual');
            } else onCreate(true);
          }}
          onTake={snapshot.directories.length ? () => setPicker('take') : undefined}
          initial={intake?.directory === selected ? intake.mode : undefined}
          consumed={() => setIntake(undefined)}
          onSelect={(context, parse, auto) => {
            if (auto && context.existingDirectory)
              setIntake({ directory: context.existingDirectory, mode: 'auto' });
            onProgressChange();
            readVersion.current++;
            setBusy(false);
            setSnapshot(context.snapshot);
            onSelectDirectory(
              context.snapshot.projectPath,
              context.existingDirectory ?? '',
              parse && !auto ? 'rules' : 'requirement',
            );
          }}
          onSettings={(tab) => {
            setSettingsTab(tab);
            onOpenSettings();
          }}
          onSaved={saved}
        />
      ) : showWriting && selected ? (
        <WritingDocument
          docType="requirement"
          sourcePath={matches ? activeTab.writingPath : undefined}
          onOpenDirectory={onOpen}
          positions={matches ? activeTab.positions : undefined}
          key={JSON.stringify([workspace.id, snapshot?.projectPath, selected, activeTab?.revision])}
          workspaceId={workspace.id}
          workspacePath={workspace.path}
          workspaceTitle={workspace.title}
          projectPath={snapshot?.projectPath ?? DEFAULT_PROJECT_PATH}
          directory={selected}
          drafts={drafts}
          api={api}
          t={t}
          onClose={onCloseDocument}
          onSaved={saved}
          onConfigureOpenViking={() => {
            setSettingsTab('openViking');
            onOpenSettings();
          }}
        />
      ) : showFiles && selected ? (
        <FilesView
          onOpenTrace={(path) => {
            if (!snapshot) return;
            setIntake({ directory: selected, mode: 'auto' });
            onSelectDirectory(snapshot.projectPath, selected, 'requirement', undefined, path);
          }}
          onWrite={() =>
            onSelectDirectory(
              snapshot?.projectPath ?? DEFAULT_PROJECT_PATH,
              selected,
              'writing',
              'requirement',
            )
          }
          onPull={() =>
            onSelectDirectory(
              snapshot?.projectPath ?? DEFAULT_PROJECT_PATH,
              selected,
              'requirement',
            )
          }
          onOpenDirectory={onOpen}
          key={JSON.stringify([workspace.id, snapshot?.projectPath, selected, activeTab?.revision])}
          workspaceId={workspace.id}
          memory={matches ? activeTab.files : undefined}
          workspaceTitle={workspace.title}
          directory={selected}
          api={api}
          t={t}
          workspacePath={workspace.path}
          projectPath={snapshot?.projectPath ?? DEFAULT_PROJECT_PATH}
          drafts={drafts}
          onSaved={() => setNotice({ tone: 'success', text: t('documentSaved') })}
          onClose={onCloseDocument}
          onConfigureOpenViking={() => {
            setSettingsTab('openViking');
            onOpenSettings();
          }}
        />
      ) : (
        <main className={css.welcome} aria-busy={busy}>
          {busy ? (
            <Skeleton layout="welcome" label={t('loading')} />
          ) : (
            <StateGuide
              kind="select"
              title={emptyTitle}
              subject={selected && <span data-devdoc-tip={selected}>{selected}</span>}
              message={
                selected
                  ? t('directoryHelp')
                  : activeTab
                    ? t('deskNotFound') +
                      ' ' +
                      [activeTab.root, activeTab.project, activeTab.directory].join('/')
                    : snapshot?.directories.length
                      ? t('deskWelcome')
                      : emptyDescription
              }
            >
              {!selected && (
                <>
                  <Button
                    variant="primary"
                    onClick={() => setPicker('select')}
                    disabled={!snapshot?.directories.length}
                  >
                    <Icon kind="folder" size={16} />
                    {t('deskOpen')}
                  </Button>
                  <Button onClick={() => onCreate()}>
                    <Icon kind="plus" size={16} />
                    {t('deskNew')}
                  </Button>
                  <Button variant="ghost" tone="business" onClick={onLocate}>
                    <Icon kind="locate" size={16} />
                    {t('deskLocate')}
                  </Button>
                  {matched && !activeTab && (
                    <Button
                      variant="ghost"
                      tone="business"
                      tooltip={matched}
                      onClick={() => setSelected(matched)}
                    >
                      {t('welcomeMatch')} · {matched.split('/').at(-1)}
                    </Button>
                  )}
                </>
              )}
            </StateGuide>
          )}
        </main>
      )}
    </>
  );
}
