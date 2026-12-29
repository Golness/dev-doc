import { DeliveryBar } from './DeliveryBar';
import { StageNavigation } from './StageNavigation';
import type { Stage } from './workTabs';
import { BranchDelivery } from './BranchDelivery';
import { TaskPlanView } from './TaskPlanView';
import { SolutionView } from './SolutionView';
import { Icon } from './Icon';
import { ReadStateGuide } from './ReadStateGuide';
import { ApplicableRules } from './ApplicableRules';
import styles from './rules.module.css';
import * as React from 'react';
import { designFor, matchesWritingType } from '../shared/documentNames';
import { WritingDocument } from './WritingDocument';
import { AppError } from '../shared/errors';
import { workspaceErrors } from '../shared/errors/workspace';
import { sidecarNames, sidecars } from '../shared/yunxiao';
import type { CreationContext } from '../shared/workspace';
import { Button } from './Controls';
import { errorText } from './errors';
import { Modal } from './Modal';
import { Notification, type NotificationNotice } from './Notification';
import { RequirementSync, type SyncProps } from './RequirementSync';
import { requirementDestination } from './requirementTarget';
import { DocumentPage } from './DocumentPage';
import { WorkspaceDocument } from './WorkspaceDocument';
import css from './ui.module.css';

type LocalDocument = { path: string; expectedBranch?: string; sync?: SyncProps['current'] };
type Props = Omit<SyncProps, 'current' | 'onComplete'> & {
  renderLibrary: React.ComponentProps<typeof ApplicableRules>['renderLibrary'];
  positions?: Map<string, number>;
  sourcePath?: string;
  directory: string;
  projectPath: string;
  onOpenDirectory?: (path?: string) => void;
  stage?: Stage;
  onStage?: (page: Stage) => void;
  editingDesign?: boolean;
  onWriteDesign?: (path?: string) => void;
  locked: boolean;
  initial?: 'auto' | 'take';
  consumed: () => void;
  onSelect: (context: CreationContext, parse: boolean, auto?: boolean) => void;
  onSaved: () => void;
};

/** Panel keys this view by workspace, project path and selected directory. */
export function RequirementView({
  directory,
  projectPath,
  sourcePath,
  stage: controlled,
  onStage: selectStage,
  editingDesign,
  onWriteDesign,
  locked,
  onSelect,
  initial,
  consumed,
  onSaved,
  positions,
  renderLibrary,
  ...props
}: Props) {
  const { workspace, api, t, drafts, onClose, onSettings } = props;
  const [document, setDocument] = React.useState<LocalDocument | null>();
  const [revision, setRevision] = React.useState(0);
  const [pinned, setPinned] = React.useState(false);
  const [localStage, change] = React.useState<Stage>('requirement');
  const stage = controlled ?? localStage;
  const onStage = selectStage ?? change;
  const rules = stage === 'rules',
    solution = stage === 'solution',
    planning = stage === 'taskPlan';
  const onPlan = () => onStage('taskPlan');
  const onSolution = () => onStage('solution');
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);

  React.useEffect(() => {
    if (!directory) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    void (async () => {
      const { files } = await api.files(workspace.id, directory, signal);
      signal.throwIfAborted();
      const candidates = files
        .filter((file) => !file.folder)
        .map((file) => file.path)
        .filter((path) => matchesWritingType(path, 'requirement'));
      if (!candidates.length || (sourcePath && !candidates.includes(sourcePath))) {
        setDocument(null);
        return;
      }
      const context = await api.context(workspace.id, signal);
      signal.throwIfAborted();
      if (context.snapshot.projectPath !== projectPath)
        throw new AppError(workspaceErrors.gitChanged);
      const destination = requirementDestination(context);
      const target = destination?.directory === directory ? destination : undefined;
      const path =
        sourcePath ??
        candidates.find((candidate) => candidate === target?.path) ??
        (candidates.length === 1 ? candidates[0] : undefined);
      if (!path) {
        setError(t('yxMultiple'));
        return;
      }
      const names = new Set(files.map((file) => file.path));
      const sync =
        target?.path === path
          ? {
              ...target,
              hasRaw: names.has(sidecarNames.raw),
              complete: sidecars.every((name) => names.has(name)),
            }
          : undefined;
      setDocument({ path, expectedBranch: sync?.branch, sync });
    })().catch((cause) => {
      if (!signal.aborted) setError(errorText(cause, t));
    });
    return () => controller.abort();
  }, [api, workspace.id, projectPath, directory, revision, t, sourcePath]);

  function refresh() {
    setDocument(undefined);
    setRevision((value) => value + 1);
  }
  function complete(context: CreationContext, updated: boolean, parse: boolean, auto?: boolean) {
    setOpen(false);
    onSelect(context, parse, auto);
    change(parse ? 'rules' : 'requirement');
    refresh();
    if (updated) setNotice({ tone: 'success', text: t('yxUpdated') });
  }
  if (error) return <ReadStateGuide t={t} error={error} onRetry={refresh} onClose={onClose} />;
  if (directory && document === undefined) return <ReadStateGuide t={t} />;
  const requirement = document?.path ?? sourcePath;
  const design = requirement && designFor(requirement);
  // A restored design or its AI review can predate a saved requirement.
  const editor = solution && editingDesign && directory && (
    <WritingDocument
      docType="design"
      sourcePath={design}
      workspaceId={workspace.id}
      workspacePath={workspace.path}
      workspaceTitle={workspace.title}
      projectPath={projectPath}
      directory={directory}
      drafts={drafts}
      api={api}
      t={t}
      positions={positions}
      onOpenDirectory={props.onOpenDirectory}
      onBusy={setBusy}
      onSaved={onSaved}
      onClose={document ? onSolution : onClose}
      onConfigureOpenViking={() => onSettings('openViking')}
    />
  );
  if (!document && editor)
    return (
      <>
        <StageNavigation stage={stage} onStage={onStage} t={t} disabled={busy || locked} />
        {editor}
      </>
    );
  if (!document && sourcePath)
    return (
      <ReadStateGuide
        t={t}
        error={t('FILE_NOT_FOUND') + ' ' + sourcePath}
        onRetry={refresh}
        onClose={onClose}
      />
    );
  if (!document)
    return (
      <RequirementSync
        {...props}
        selected={directory ? { directory, project: projectPath } : undefined}
        onDesign={directory && onWriteDesign ? () => onWriteDesign() : undefined}
        onComplete={complete}
      />
    );

  return (
    <>
      <Notification notice={notice} onDismiss={setNotice} />
      <StageNavigation stage={stage} onStage={onStage} t={t} disabled={busy || locked}>
        {rules && (
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={pinned}
            onClick={() => setPinned(!pinned)}
          >
            <Icon kind="pin" size={14} />
            {t(pinned ? 'deskUnpinCompare' : 'deskCompare')}
          </Button>
        )}
      </StageNavigation>
      <DeliveryBar
        target={{
          workspaceId: workspace.id,
          expectedProjectPath: projectPath,
          directory,
          path: document.path,
        }}
        workspace={workspace.path}
        t={t}
        stage={stage}
        onStage={onStage}
        drafts={drafts}
        send={api.request}
        initial={initial}
        consumed={consumed}
        locked={busy || locked}
      >
        <div className={styles.work} data-pinned={rules && pinned}>
          {stage === 'delivery' && (
            <BranchDelivery t={t} locked={busy || locked} onStage={onStage} />
          )}
          {(planning || stage === 'coding') && (
            <TaskPlanView
              key={JSON.stringify([workspace.id, projectPath, directory, document.path, stage])}
              target={{
                workspaceId: workspace.id,
                path: document.path,
                directory,
                expectedProjectPath: projectPath,
              }}
              workspace={workspace.path}
              t={t}
              send={api.request}
              drafts={drafts}
              coding={stage === 'coding'}
              onPlan={onPlan}
              onCoding={() => onStage('coding')}
              onSolution={onSolution}
              onRules={() => onStage('rules')}
              onSettings={() => onSettings('basic')}
            />
          )}
          {editor ||
            (solution && (
              <SolutionView
                positions={positions}
                readImage={(source, signal) =>
                  api.readImage(
                    {
                      workspaceId: workspace.id,
                      directory,
                      expectedProjectPath: projectPath,
                      path: designFor(document.path),
                    },
                    source,
                    signal,
                  )
                }
                target={{
                  directory,
                  path: document.path,
                  expectedProjectPath: projectPath,
                  workspaceId: workspace.id,
                }}
                workspace={workspace.path}
                send={api.request}
                drafts={drafts}
                t={t}
                onSaved={onSaved}
                onBack={() => onStage('requirement')}
                onRules={() => onStage('rules')}
                onSettings={() => onSettings('basic')}
                onWrite={onWriteDesign && (() => onWriteDesign(design))}
                onPlan={onPlan}
              />
            ))}
          {(stage === 'requirement' || (rules && pinned)) && (
            <div className={styles.manuscript}>
              <DocumentPage
                onOpenDirectory={props.onOpenDirectory}
                positions={positions}
                source={document}
                feature={t('requirement')}
                renderEditor={(editor) => (
                  <WorkspaceDocument
                    {...editor}
                    readOnly={directory.startsWith('trace:') || editor.readOnly}
                  />
                )}
                workspaceId={workspace.id}
                workspacePath={workspace.path}
                workspaceTitle={workspace.title}
                directory={directory}
                projectPath={projectPath}
                api={api}
                t={t}
                drafts={drafts}
                afterTitle={
                  !directory.startsWith('trace:') && (
                    <Button
                      size="sm"
                      aria-haspopup="dialog"
                      disabled={busy || locked}
                      onClick={() => setOpen(true)}
                    >
                      {t('yxSync')}
                    </Button>
                  )
                }
                onBusy={setBusy}
                onClose={onClose}
                onSaved={onSaved}
                onConfigureOpenViking={() => onSettings('openViking')}
              />
            </div>
          )}
          {rules && (
            <ApplicableRules
              send={api.request}
              renderLibrary={renderLibrary}
              onDocument={() => onStage('requirement')}
              onOpenDirectory={props.onOpenDirectory}
              onSettings={() => onSettings('openViking')}
              t={t}
              workspaceId={workspace.id}
              directory={directory}
              path={document.path}
              expectedProjectPath={projectPath}
            />
          )}
        </div>
      </DeliveryBar>
      {open &&
        (document.sync ? (
          <RequirementSync
            {...props}
            onClose={() => setOpen(false)}
            current={document.sync}
            onComplete={complete}
          />
        ) : (
          <Modal title={t('yxSync')} t={t} onClose={() => setOpen(false)}>
            <p role="alert">{t('yxWrongTarget')}</p>
          </Modal>
        ))}
    </>
  );
}
