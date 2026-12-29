import { readRetrySource, verifyRetryTarget, type TaskRetry } from './retrySource';
import { locateSession, locationOptions, type LocateSource, type LocateChoice } from './locate';
import { LocateFeedback } from './LocateFeedback';
import { EditorStatusTarget } from './EditorStatus';
import { StatusPath } from './StatusPath';
import { WorkspaceView, type Navigation } from './WorkspaceView';
import { NavigationRail } from './NavigationRail';
import { ContextMenu } from './ContextMenu';
import { RequirementTabs } from './RequirementTabs';
import { OverviewScope, type Overview } from './useOverview';
import { DeliveryOverview, DemandSwitch } from './DeliveryOverview';
import type { Flow } from './overviewModel';
import { designFor, type WritingType } from '../shared/documentNames';
import { isStage, useWorkTabs, type WorkTab, type Page } from './workTabs';
import { Skeleton, StateGuide } from './StateGuide';
import { WorkspaceTaskScope, WorkspaceTasks } from './WorkspaceTasks';
import type { OpenSubagent } from './AgentTaskTray';
import { type RuleProps, RuleContext, ruleKey } from './ruleRuns';
import { workspaceErrors } from '../shared/errors/workspace';
import { DefaultsContext } from './DefaultsContext';
import { TooltipScope } from './TooltipScope';
import { clientDefaults, defaults } from '../shared/defaults';
import { OpenVikingContext } from './OpenVikingContext';
import { openVikingApi, type OpenVikingApi } from './openvikingApi';
import { NavigationLocks } from './navigationLocks';
import { NavigationLockContext } from './NavigationLockContext';
import { FieldHelp } from './FieldHelp';
import { StandardsView } from './StandardsView';
import { DiffTarget } from './TextDiff';
import { DocumentDrafts } from './drafts';
import { ProbeContext, type ProbeProps } from './probes';
import { WritingContext, type WritingProps } from './writingDrafts';
import * as React from 'react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { Snapshot, Workspace } from '../shared/workspace';
import { AppError } from '../shared/workspace';
import type { Api } from './api';
import type { Translate } from './locale';
import { errorText } from './errors';
import { Icon } from './Icon';
import { Notification, type NotificationNotice } from './Notification';
import { Picker } from './Picker';
import { Button } from './Controls';
import css from './ui.module.css';

type ActiveFeature = Page | 'overview' | 'standards' | 'settings' | null;

interface PanelProps extends ProbeProps, WritingProps, RuleProps {
  openSubagent?: OpenSubagent;
  locks?: NavigationLocks;
  openViking?: OpenVikingApi;
  sessionId: string;
  api: Api;
  t: Translate;
  drafts?: DocumentDrafts;
}

/** Navigation locks are isolated to this panel instance, with one owner per editing entry. */
export function Panel(props: PanelProps) {
  const [locks] = useState(() => props.locks ?? new NavigationLocks());
  return (
    <OpenVikingContext.Provider value={props.openViking ?? openVikingApi}>
      <NavigationLockContext.Provider value={locks}>
        <ProbeContext.Provider value={{ probes: props.probes, useProbe: props.useProbe }}>
          <WritingContext.Provider value={{ writing: props.writing, useWriting: props.useWriting }}>
            <PanelView {...props} locks={locks} />
          </WritingContext.Provider>
        </ProbeContext.Provider>
      </NavigationLockContext.Provider>
    </OpenVikingContext.Provider>
  );
}

function PanelView({
  openSubagent,
  rules,
  useRules,
  sessionId,
  api,
  t,
  drafts: providedDrafts,
  locks,
}: PanelProps & { locks: NavigationLocks }) {
  const entries = React.useSyncExternalStore(locks.subscribe, locks.getSnapshot);
  const navigationLocked = entries.some(
    (entry) => entry.resource.kind === 'settings' || entry.state !== 'dirty',
  );
  const [localDrafts] = useState(() => new DocumentDrafts());
  const drafts = providedDrafts ?? localDrafts;
  // A hidden tab may hold the only unsaved copy even when its editor is no longer mounted.
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (
        drafts.dirty ||
        entries.some((entry) => entry.resource.kind === 'settings' && entry.state === 'dirty')
      )
        event.preventDefault();
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [drafts, entries]);
  const recoveryFailed = React.useSyncExternalStore(drafts.subscribe, drafts.hasFailure);
  const [tuning, setTuning] = useState(() => clientDefaults(defaults));
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [sessionWorkspace, setSessionWorkspace] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<string>();
  const [workspaceId, setWorkspaceId] = useState('');
  const [loading, setLoading] = useState(true);
  const [activeFeature, setActiveFeature] = useState<ActiveFeature>('files');
  const [stats, setStats] = useState<HTMLSpanElement | null>(null);
  const [diffTarget, setDiffTarget] = useState<HTMLDivElement | null>(null);
  const showOverview = activeFeature === 'overview';
  const showFiles = activeFeature === 'files';
  const showWriting = activeFeature === 'writing';
  const showStandards = activeFeature === 'standards';
  const showSettings = activeFeature === 'settings';
  const [directoryStatus, setDirectoryStatus] = useState<{ scope: string; directory: string }>();
  const [notice, setNotice] = useState<NotificationNotice | null>(null);
  const reportDirectory = useCallback((scope: string, directory: string) => {
    setDirectoryStatus({ scope, directory });
    setNotice(null);
  }, []);
  const [status, setStatus] = useState<{ scope: string; snapshot?: Snapshot }>();
  const reportSnapshot = useCallback((scope: string, snapshot: Snapshot | undefined) => {
    setStatus({ scope, snapshot });
  }, []);
  const [error, setError] = useState('');
  const [choices, setChoices] = useState<LocateSource>();
  const [locateError, setLocateError] = useState('');
  const [locating, setLocating] = useState(false);
  const locateAnchor = useRef<HTMLButtonElement>(null);
  const [choosingWorkspace, chooseWorkspace] = useState(false);
  const [navigation, setNavigation] = useState<Navigation>();
  const [createAnchor, setCreateAnchor] = useState<HTMLButtonElement>();
  const [navigating, setNavigating] = useState(false);
  const action = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  useEffect(() => {
    setNavigating(false);
    setLocating(false);
    setCreateAnchor(undefined);
    setLocateError('');
    chooseWorkspace(false);
    setChoices(undefined);
    setNavigation(undefined);
    return () => action.current?.abort();
  }, [sessionId]);
  const session = useRef(sessionId);
  const id = useId();
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api
      .catalog(sessionId, controller.signal)
      .then(async (catalog) => {
        if (controller.signal.aborted) {
          return;
        }
        const recovered =
          catalog.recoveryScope && !tabs.tabs.length
            ? await drafts.restore(catalog.recoveryScope, catalog.workspaces, controller.signal)
            : undefined;
        if (controller.signal.aborted) return;
        const restored = recovered?.tabs.find(
          (tab) =>
            tab.id === recovered.current &&
            catalog.workspaces.some((w) => w.id === tab.workspaceId && w.path === tab.root),
        );
        if (recovered) tabs.restore(recovered);
        if (restored) setActiveFeature(restored.page);
        setTuning(catalog.defaults ?? clientDefaults(defaults));
        setWorkspaces(catalog.workspaces);
        setSessionWorkspace(catalog.currentWorkspaceId);
        const sameSession = session.current === sessionId;
        setWorkspaceId((previous) =>
          restored
            ? restored.workspaceId
            : sameSession && catalog.workspaces.some((w) => w.id === previous)
              ? previous
              : tabs.active &&
                  catalog.workspaces.some(
                    (w) => w.id === tabs.active?.workspaceId && w.path === tabs.active?.root,
                  )
                ? tabs.active.workspaceId
                : (catalog.currentWorkspaceId ?? ''),
        );
        session.current = sessionId;
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(errorText(cause, t));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [api, sessionId, t]);
  // Another window may change both settings and the authorized registry.
  useEffect(() => {
    if (loading || navigating) return;
    const controller = new AbortController();
    let reading = false;
    const refresh = () => {
      if (reading) return;
      reading = true;
      void api
        .catalog(sessionId, controller.signal)
        .then(({ defaults: next, workspaces: authorized }) => {
          if (controller.signal.aborted) return;
          setTuning(next ?? clientDefaults(defaults));
          setWorkspaces((old) =>
            JSON.stringify(old) === JSON.stringify(authorized) ? old : authorized,
          );
        })
        .catch(() => {
          if (!controller.signal.aborted) console.warn('DEVDOC_DEFAULTS_REFRESH_FAILED');
        })
        .finally(() => {
          reading = false;
        });
    };
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      controller.abort();
    };
  }, [api, sessionId, loading, navigating]);
  const workspace = workspaces.find((item) => item.id === workspaceId);
  const tabs = useWorkTabs(drafts, workspaces);
  const displayedRuleKey = useRef<string>(undefined);
  const [reviewRequest, setReviewRequest] = useState<{ key: string; consume: () => void }>();
  const activeTab = tabs.active;
  const reviewKey =
    activeFeature === 'rules' &&
    activeTab?.requirementPath &&
    ruleKey(activeTab.root, {
      workspaceId: activeTab.workspaceId,
      expectedProjectPath: activeTab.project,
      directory: activeTab.directory,
      path: activeTab.requirementPath,
    });
  useEffect(() => {
    if (
      reviewRequest &&
      (loading ||
        (reviewRequest.key !== reviewKey && reviewRequest.key !== displayedRuleKey.current))
    )
      setReviewRequest(undefined);
  }, [reviewKey, reviewRequest, loading]);
  useEffect(() => {
    if (!loading) drafts.remember({ tabs: tabs.tabs, current: tabs.current, recent: tabs.recent });
  }, [drafts, tabs.tabs, tabs.current, tabs.recent, loading]);
  useEffect(() => () => drafts.flush(), [drafts]);
  const canSwitch =
    showSettings && entries.every((entry) => entry.state === 'dirty') && !loading && !navigating;
  function selectWorkspace(value: string) {
    if (!workspaces.some((item) => item.id === value)) return;
    action.current?.abort();
    setNavigation(undefined);
    setNotice(null);
    setError('');
    const tab = tabs.latest(value);
    if (tab) tabs.activate(tab.id);
    else tabs.clearSelection();
    if (!showSettings && !showStandards) setActiveFeature(tab?.page ?? 'files');
    setWorkspaceId(value);
  }
  const blocked = navigationLocked || loading || navigating;
  function toggle(page: 'settings' | 'standards' | 'requirement') {
    setNavigation(undefined);
    setNotice(null);
    if (page === 'requirement' && showOverview && isStage(tabs.active?.page)) {
      setActiveFeature(tabs.active.page);
      return;
    }
    if (page === 'requirement') tabs.changePage(page);
    setActiveFeature((current) => (current === page ? null : page));
  }
  function activate(tab?: WorkTab) {
    if (blocked) return;
    if (tab && !tabs.available(tab)) {
      setError(t('deskNotFound'));
      return;
    }
    setNavigation(undefined);
    setNotice(null);
    setError('');
    if (tab) {
      tabs.activate(tab.id);
      setWorkspaceId(tab.workspaceId);
      setActiveFeature(tab.page);
    } else {
      tabs.clearSelection();
      setActiveFeature('files');
    }
  }
  function visit(
    target: Workspace,
    project: string,
    directory: string,
    page?: Page,
    type?: WritingType,
    sourcePath?: string,
  ) {
    setWorkspaceId(target.id);
    setActiveFeature(
      tabs.open(
        target,
        project,
        directory,
        page,
        type,
        isStage(activeFeature) ? 'requirement' : showWriting ? 'writing' : 'files',
        sourcePath,
      ),
    );
    setNavigation(undefined);
    setError('');
    setNotice(null);
  }
  const directoryScope = JSON.stringify([workspace?.id, workspace?.path]);
  const directory = directoryStatus?.scope === directoryScope ? directoryStatus.directory : '';
  const directorySelected = !!directory;
  function openDocuments(kind: 'files' | 'writing') {
    if (navigationLocked) return;
    if (!directorySelected) {
      setNotice({ tone: 'warning', text: t('chooseDirectoryFirst') });
      return;
    }
    setNotice(null);
    setNavigation(undefined);
    tabs.changePage(kind);
    setActiveFeature((current) => (current === kind ? null : kind));
  }
  async function openDirectory(path?: string) {
    if (!workspace || !directory || navigating || loading) return;
    const controller = new AbortController();
    action.current?.abort();
    action.current = controller;
    setError('');
    setNavigating(true);
    try {
      if (path && !project) throw new AppError(workspaceErrors.gitChanged);
      await api.open(
        workspace.id,
        directory,
        controller.signal,
        path && project ? { path, expectedProjectPath: project } : undefined,
      );
      if (!controller.signal.aborted) setNotice({ tone: 'success', text: t('opened') });
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause, t));
    } finally {
      if (!controller.signal.aborted) setNavigating(false);
    }
  }
  async function retryTask(target: TaskRetry) {
    const workspace = workspaces.find(
      (ws) => ws.id === target.workspaceId && ws.path === target.workspacePath,
    );
    if (!workspace || navigationLocked) return;
    action.current?.abort();
    const controller = new AbortController();
    action.current = controller;
    setNavigating(true);
    setError('');
    try {
      if (target.page === 'writing') {
        const source = await readRetrySource(api, drafts, workspace, target, controller.signal);
        controller.signal.throwIfAborted();
        visit(
          workspace,
          target.projectPath,
          target.directory,
          'writing',
          target.docType,
          target.path,
        );
        target.start(source);
      } else {
        await verifyRetryTarget(api, workspace, target, controller.signal);
        controller.signal.throwIfAborted();
        visit(workspace, target.projectPath, target.directory, 'rules', undefined, target.path);
        target.start();
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause, t));
    } finally {
      if (!controller.signal.aborted) setNavigating(false);
    }
  }

  async function navigate(
    kind: 'locate' | 'create',
    choice?: LocateChoice,
    start?: 'writing' | 'hotfix',
  ) {
    if (navigationLocked) return;
    if (navigation?.mode === 'create' && navigation.intent === kind) {
      setNavigation(undefined);
      return;
    }
    action.current?.abort();
    const controller = new AbortController();
    action.current = controller;
    setNavigation(undefined);
    setNavigating(true);
    setError('');
    setLocating(kind === 'locate');
    setLocateError('');
    try {
      const result =
        kind === 'locate'
          ? await locateSession(api, sessionId, controller.signal, choices, choice)
          : undefined;
      const destination = result?.workspace ?? workspace;
      if (!destination) throw new AppError(workspaceErrors.sessionWorkspaceMissing);
      const target = destination.id;
      const context = result?.context ?? (await api.context(target, controller.signal));
      controller.signal.throwIfAborted();
      if (result) {
        setSessionWorkspace(target);
        setTuning(result.catalog.defaults ?? clientDefaults(defaults));
        setWorkspaces(result.catalog.workspaces);
        if (!choice && (context.ambiguous || (!context.identity && !context.existingDirectory))) {
          setChoices(result);
          return;
        }
        setChoices(undefined);
        const selected =
          choice && 'directory' in choice ? choice.directory : context.existingDirectory;
        if (selected) {
          visit(destination, context.snapshot.projectPath, selected);
          setNavigation({
            workspaceId: target,
            previousWorkspace:
              workspace && (workspace.id !== target || workspace.path !== destination.path)
                ? workspace.title
                : undefined,
            context,
            mode: 'select',
            intent: kind,
            createBranch: false,
            token: ++sequence.current,
          });
          return;
        } else if (!workspace) setWorkspaceId(target);
      }
      setNavigation({
        workspaceId: target,
        context,
        mode: kind === 'locate' && context.existingDirectory ? 'select' : 'create',
        intent: kind,
        writeAfterCreate: start === 'writing',
        initialBranchKind: start === 'hotfix' ? 'hotfix' : undefined,
        createBranch:
          context.canCreateBranch &&
          (kind === 'locate'
            ? !context.identity
            : context.existingDirectory !== null || context.ambiguous),
        token: ++sequence.current,
      });
    } catch (cause) {
      if (!controller.signal.aborted) {
        setChoices(undefined);
        if (kind === 'locate')
          setLocateError(
            !sessionId
              ? t('noLocateSession')
              : cause instanceof AppError &&
                  cause.code === workspaceErrors.sessionWorkspaceMissing &&
                  !workspaces.length
                ? t('noWorkspace')
                : errorText(cause, t),
          );
        else setError(errorText(cause, t));
      }
    } finally {
      if (!controller.signal.aborted) {
        setNavigating(false);
        setLocating(false);
      }
    }
  }
  const [manageTabs, setManageTabs] = useState(false);
  const controls = (editPath?: () => void, projectPath?: string) => (
    <div className={`${css.field} ${css.workspaceField}`}>
      {entries.length > 0 && (
        <FieldHelp
          id={id + '-document-lock'}
          label={t('unsavedChanges')}
          text={
            <div className={css.lockList}>
              {entries.map((entry, index) => (
                <div key={index} className={css.lockDetails}>
                  <strong>{entry.feature}</strong>
                  <dl>
                    <dt>{t('workspace')}</dt>
                    <dd>{entry.workspace.title}</dd>
                    {entry.resource.kind === 'file' && (
                      <>
                        <dt>{t('statusFile')}</dt>
                        <dd>{entry.resource.path}</dd>
                      </>
                    )}
                    <dt>{t('statusState')}</dt>
                    <dd>
                      {t(
                        entry.state === 'saving'
                          ? 'statusSaving'
                          : entry.state === 'loading'
                            ? 'loading'
                            : 'statusUnsaved',
                      )}
                    </dd>
                  </dl>
                  <p>
                    {t(
                      entry.state !== 'dirty'
                        ? 'statusWait'
                        : entry.resource.kind === 'file'
                          ? 'unsavedNavigation'
                          : 'statusSettingsAction',
                    )}
                  </p>
                </div>
              ))}
            </div>
          }
        />
      )}
      <label htmlFor={id}>{t('workspace')}</label>
      <div className={css.controlRow}>
        <Picker
          icon={<Icon kind="folder" size={16} />}
          key={sessionId}
          opened={choosingWorkspace}
          onCancel={() => chooseWorkspace(false)}
          extra={
            editPath
              ? (close) => (
                  <Button
                    size="sm"
                    tooltip={t('edit')}
                    variant="ghost"
                    disabled={blocked || showSettings}
                    onClick={() => {
                      close();
                      editPath();
                    }}
                  >
                    <Icon kind="settings" size={16} />
                    {t('projectPath')} · {projectPath}
                  </Button>
                )
              : undefined
          }
          id={id}
          label={t('workspace')}
          placeholder={t('chooseWorkspace')}
          t={t}
          options={workspaces.map((item) => ({
            value: item.id,
            label: item.title,
            title: [
              item.path,
              item.id === sessionWorkspace ? t('deskSession') : '',
              tabs.latest(item.id)?.directory,
              t('workspaceTabCount', {
                count: tabs.tabs.filter(
                  (tab) => tab.workspaceId === item.id && tab.root === item.path,
                ).length,
              }),
            ]
              .filter(Boolean)
              .join(' · '),
          }))}
          value={workspaceId}
          disabled={blocked && !canSwitch}
          onChange={(value) => {
            chooseWorkspace(false);
            if (value === workspaceId) return;
            if (!blocked) selectWorkspace(value);
            else if (canSwitch) setSwitchTarget(value);
          }}
        />
      </div>
    </div>
  );
  const project =
    workspace && status?.scope === workspace.id + ':' + workspace.path
      ? status.snapshot?.projectPath
      : undefined;
  function openFlow(row: Flow, action = false) {
    if (blocked) return;
    const existing = tabs.tabs.find((tab) => tab.id === row.tabId);
    if (
      !action &&
      existing &&
      isStage(existing.page) &&
      (!row.path || existing.requirementPath === row.path)
    ) {
      activate(existing);
      return;
    }
    visit(row.workspace, row.project, row.directory, row.stage, undefined, row.path || undefined);
  }
  function startRequirement() {
    if (!workspace && workspaces[0]) setWorkspaceId(workspaces[0].id);
    tabs.clearSelection();
    setActiveFeature('requirement');
  }
  function toggleCreateMenu(anchor: HTMLButtonElement) {
    if (blocked || !workspace) return;
    setCreateAnchor((current) => (current === anchor ? undefined : anchor));
  }
  function selectCreation(source: 'local' | 'yunxiao' | 'hotfix') {
    setCreateAnchor(undefined);
    createAnchor?.focus({ preventScroll: true });
    if (blocked || !workspace) return;
    if (source === 'yunxiao') {
      setNavigation(undefined);
      startRequirement();
    } else {
      void navigate('create', undefined, source === 'hotfix' ? 'hotfix' : undefined);
    }
  }
  const global = showOverview && !navigation;
  const locateButton = (
    <Button
      ref={locateAnchor}
      size="sm"
      variant="ghost"
      aria-label={t('locate')}
      aria-busy={locating}
      tooltip={blocked && !locating ? t('railBlocked') : locating ? t('locating') : t('locateHint')}
      disabled={blocked}
      onClick={() => void navigate('locate')}
    >
      <Icon kind="locate" size={16} />
      <span className={css.openedLabel}>{t('locate')}</span>
    </Button>
  );
  function openOverview(model: Overview) {
    setNavigation(undefined);
    setError('');
    setNotice(null);
    setActiveFeature('overview');
    if (global) model.refresh();
  }
  const panel = (model: Overview) => (
    <TooltipScope className={css.shell}>
      {createAnchor && workspace && !blocked && (
        <ContextMenu
          anchor={createAnchor}
          label={t('newRequirement')}
          onClose={() => setCreateAnchor(undefined)}
        >
          <Button role="menuitem" variant="ghost" onClick={() => selectCreation('local')}>
            <Icon kind="document" size={16} />
            {t('localRequirement')}
          </Button>
          <Button role="menuitem" variant="ghost" onClick={() => selectCreation('yunxiao')}>
            <Icon kind="download" size={16} />
            {t('yxSync')}
          </Button>
          <Button role="menuitem" variant="ghost" onClick={() => selectCreation('hotfix')}>
            <Icon kind="bug" size={16} />
            {t('bugFix')}
          </Button>
        </ContextMenu>
      )}
      {locateError && (
        <LocateFeedback
          t={t}
          error={locateError}
          anchor={locateAnchor}
          close={() => setLocateError('')}
          retry={() => void navigate('locate')}
          choose={() => {
            setLocateError('');
            chooseWorkspace(true);
          }}
        />
      )}
      {choices && (
        <Picker
          label={t(choices.context.ambiguous ? 'locateCandidates' : 'locateManual')}
          extra={
            !choices.context.ambiguous && (
              <Button
                size="sm"
                variant="ghost"
                disabled={navigating}
                onClick={() => void navigate('locate', { create: true })}
              >
                {t('new')}
              </Button>
            )
          }
          id={id + '-locate'}
          value=""
          placeholder={t('chooseDirectory')}
          onDismiss={() => {
            action.current?.abort();
            setNavigating(false);
            setLocating(false);
            setChoices(undefined);
          }}
          t={t}
          disabled={navigating}
          options={locationOptions(
            choices.context,
            tabs.latest(choices.workspace.id)?.directory,
          ).map((path) => ({
            value: path,
            label: path,
            title: [
              choices.workspace.title,
              choices.context.branch,
              [choices.workspace.path, choices.context.snapshot.projectPath, path].join('/'),
              tabs.tabs.some(
                (tab) =>
                  tab.workspaceId === choices.workspace.id &&
                  tab.root === choices.workspace.path &&
                  tab.project === choices.context.snapshot.projectPath &&
                  tab.directory === path,
              )
                ? t('deskTabs')
                : '',
            ]
              .filter(Boolean)
              .join(' · '),
          }))}
          onChange={(value) => {
            if (!navigating) void navigate('locate', { directory: value });
          }}
        />
      )}
      <div ref={setDiffTarget} className={css.diffTarget} />
      <div className={css.frame}>
        <NavigationRail
          label={t('documentActions')}
          disabledHint={blocked ? t('railBlocked') : t('noWorkspace')}
          items={[
            {
              label: t('flowRail'),
              icon: 'overview',
              selected: global,
              disabled: blocked,
              badge: {
                count: model.todo,
                label: t('flowTitle') + ' · ' + t('flowTodo') + ' ' + model.todo,
                run: () => {
                  model.reset();
                  model.select('todo');
                  openOverview(model);
                },
              },
              run: () => openOverview(model),
            },
            {
              label: t('requirement'),
              icon: 'requirement',
              selected: isStage(activeFeature) || (directorySelected && showWriting),
              disabled: blocked,
              run: () =>
                workspace
                  ? toggle('requirement')
                  : setNotice({ tone: 'info', text: t('chooseWorkspace') }),
            },
            {
              label: t('files'),
              icon: 'document',
              separator: true,
              selected: directorySelected && showFiles,
              disabled: blocked || !workspace,
              unavailable: !directorySelected,
              hint: directorySelected ? undefined : t('chooseDirectoryFirst'),
              run: () => openDocuments('files'),
            },
            {
              label: t('new'),
              icon: 'plus',
              disabled: blocked || !workspace,
              menuExpanded: !!createAnchor,
              run: (event) => toggleCreateMenu(event.currentTarget),
            },
            {
              label: t('libraryHeading'),
              icon: 'standards',
              bottom: true,
              selected: showStandards,
              disabled: blocked,
              run: () => toggle('standards'),
            },
            {
              label: t('settings'),
              icon: 'settings',
              selected: showSettings,
              disabled: blocked || !workspace,
              run: () => toggle('settings'),
            },
          ]}
        />
        <section className={css.panel} aria-label="DevDoc">
          {(loading || !workspace) && (
            <header className={css.toolbar}>
              {controls()}
              {locateButton}
            </header>
          )}
          {locating && (
            <div className={css.message} role="status">
              {t('locating')}
            </div>
          )}
          {recoveryFailed && (
            <p role="alert" className={css.message}>
              {t('recoveryFailed')}
            </p>
          )}
          {error && (
            <p className={css.message} role="alert">
              {error}
            </p>
          )}
          {loading ? (
            <Skeleton layout="welcome" label={t('loading')} />
          ) : global ? (
            <DeliveryOverview
              locateButton={workspace && locateButton}
              t={t}
              model={model}
              open={openFlow}
              disabled={blocked}
              onStart={startRequirement}
            />
          ) : !workspace && showStandards ? (
            <StandardsView t={t} onClose={() => setActiveFeature(null)} />
          ) : workspace ? (
            <WorkspaceView
              locateButton={locateButton}
              writingButton={
                tabs.active && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('writing')}
                    aria-pressed={showWriting}
                    tooltip={
                      blocked
                        ? t('railBlocked')
                        : directorySelected
                          ? t('writing')
                          : t('chooseDirectoryFirst')
                    }
                    disabled={blocked}
                    aria-disabled={!directorySelected}
                    onClick={() => openDocuments('writing')}
                  >
                    <Icon kind="writing" size={16} />
                    <span className={css.openedLabel}>{t('writing')}</span>
                  </Button>
                )
              }
              pendingSwitch={
                switchTarget && canSwitch
                  ? {
                      title:
                        workspaces.find((item) => item.id === switchTarget)?.title ?? switchTarget,
                      resolve: (confirmed) => {
                        setSwitchTarget(undefined);
                        if (confirmed) selectWorkspace(switchTarget);
                      },
                    }
                  : undefined
              }
              key={JSON.stringify([workspace.id, workspace.path])}
              onOpen={(path) => void openDirectory(path)}
              activeTab={tabs.active}
              onSelectDirectory={(project, directory, page, type, path) => {
                if (directory) visit(workspace, project, directory, page, type, path);
                else tabs.clearSelection();
              }}
              opened={tabs.tabs}
              onManageTabs={() => setManageTabs(true)}
              tabBar={
                <div className={css.workRow}>
                  <div className={css.tabGroup}>
                    <RequirementTabs
                      managing={manageTabs}
                      dismiss={() => setManageTabs(false)}
                      api={api}
                      drafts={drafts}
                      t={t}
                      workspaces={workspaces}
                      model={tabs}
                      onActivate={activate}
                      locked={blocked}
                    />
                  </div>
                  {isStage(activeFeature) && tabs.active && (
                    <DemandSwitch
                      model={model}
                      t={t}
                      open={openFlow}
                      current={model.current}
                      disabled={blocked}
                    />
                  )}
                </div>
              }
              workspaces={workspaces}
              onCreatedIn={(target, project, directory, write) =>
                visit(
                  target,
                  project,
                  directory,
                  directory.startsWith('trace:') ? 'requirement' : write ? 'writing' : 'files',
                  write ? 'requirement' : undefined,
                )
              }
              onLocate={() => void navigate('locate')}
              onCreate={(write) =>
                void navigate('create', undefined, write ? 'writing' : undefined)
              }
              onSnapshotChange={reportSnapshot}
              onProgressChange={model.refresh}
              directoryScope={directoryScope}
              onDirectoryChange={reportDirectory}
              navigationLocked={navigationLocked || navigating}
              workspace={workspace}
              drafts={drafts}
              api={api}
              t={t}
              controls={controls}
              onCloseSettings={() => setActiveFeature(tabs.active?.page ?? 'files')}
              onOpenSettings={() => setActiveFeature('settings')}
              showSettings={showSettings}
              showStandards={showStandards}
              showRequirement={isStage(activeFeature)}
              showWriting={showWriting}
              onCloseDocument={() =>
                setActiveFeature(showStandards ? (tabs.active?.page ?? 'files') : null)
              }
              showFiles={showFiles}
              navigation={
                navigation?.mode === 'create' || navigation?.workspaceId === workspace.id
                  ? navigation
                  : undefined
              }
              onCloseCreation={() => setNavigation(undefined)}
            />
          ) : (
            <StateGuide
              kind="select"
              title={t('chooseWorkspace')}
              message={workspaces.length ? t('workspaceHelp') : t('noWorkspace')}
            />
          )}
        </section>
      </div>
      <footer className={css.status} aria-label={t('workspaceStatus')}>
        {global ? (
          <span>{t('flowTitle')}</span>
        ) : workspace ? (
          <StatusPath
            key={JSON.stringify([directoryScope, project, directory])}
            root={workspace.path}
            project={project}
            directory={directory}
            t={t}
            onOpen={() => void openDirectory()}
            disabled={loading || navigating}
          />
        ) : (
          <span>—</span>
        )}
        {!loading && session.current === sessionId && (
          <WorkspaceTasks key={sessionId} t={t} openSubagent={blocked ? undefined : openSubagent} />
        )}
        <span className={css.statusDetails} ref={setStats} />
        <span>
          {global
            ? t('flowRange', { count: workspaces.length })
            : workspace && status?.scope === `${workspace.id}:${workspace.path}` && status.snapshot
              ? t('count', { count: status.snapshot.directories.length })
              : '—'}
        </span>
      </footer>
      <Notification notice={notice} onDismiss={setNotice} />
    </TooltipScope>
  );
  return (
    <DefaultsContext.Provider value={tuning}>
      <RuleContext.Provider
        value={{
          rules,
          useRules,
          workspace: workspace?.path ?? '',
          reviewRequest,
          displayedRuleKey,
        }}
      >
        <WorkspaceTaskScope
          onRetry={blocked ? undefined : retryTask}
          viewingRules={activeFeature === 'rules'}
          requirementPath={tabs.active?.requirementPath}
          writingPath={
            showWriting
              ? tabs.active?.writingPath
              : tabs.active?.requirementPath && designFor(tabs.active.requirementPath)
          }
          writingType={
            showWriting
              ? 'requirement'
              : activeFeature === 'solution' && tabs.active?.editingDesign
                ? 'design'
                : undefined
          }
          workspaces={workspaces}
          onJump={
            blocked
              ? undefined
              : (target, path, folder, sourcePath, type, page) => {
                  if (page === 'ruleReview') {
                    const key = ruleKey(target.path, {
                      workspaceId: target.id,
                      expectedProjectPath: path,
                      directory: folder,
                      path: sourcePath,
                    });
                    setReviewRequest({ key, consume: () => setReviewRequest(undefined) });
                    if (key !== displayedRuleKey.current)
                      visit(target, path, folder, 'rules', undefined, sourcePath);
                    return;
                  }
                  visit(
                    target,
                    path,
                    folder,
                    page ?? (type ? 'writing' : 'rules'),
                    type,
                    sourcePath,
                  );
                }
          }
          directory={directory}
          projectPath={project}
          workspaceId={workspaceId}
          t={t}
        >
          <DiffTarget.Provider value={diffTarget}>
            <EditorStatusTarget.Provider value={stats}>
              <OverviewScope
                key={sessionId}
                api={api}
                workspaces={workspaces}
                tabs={tabs}
                visible={global}
              >
                {panel}
              </OverviewScope>
            </EditorStatusTarget.Provider>
          </DiffTarget.Provider>
        </WorkspaceTaskScope>
      </RuleContext.Provider>
    </DefaultsContext.Provider>
  );
}
