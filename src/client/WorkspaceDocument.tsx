import type { Api } from './api';
import { saveDocument } from './saveDocument';
import { DraftConflict } from './DraftConflict';
import { AppError } from '../shared/errors';
import { workspaceErrors } from '../shared/errors/workspace';
import { useRunningDocuments } from './documentActivity';
import * as React from 'react';
import { requirementFor } from '../shared/documentNames';
import { DocumentEditor } from './DocumentEditor';
import { Notification, type NotificationNotice } from './Notification';
import { RuleContext, useRuleSchedule } from './ruleRuns';
import { RuleActionButton } from './RuleActionButton';
import { FileIndexDialog } from './FileIndexDialog';
import { Button } from './Controls';
import { Icon } from './Icon';

type Props = Omit<
  React.ComponentProps<typeof DocumentEditor>,
  'saveAction' | 'moreActions' | 'onSaved' | 'persist' | 'readImage' | 'stage'
> & {
  onSaved: (text: string) => void;
  onConfigureOpenViking?: () => void;
  workspacePath: string;
  api: Api;
  workspaceId: string;
  projectPath: string;
  directory: string;
  conflict?: { text: string; exists: boolean };
  onDisk: (text: string) => void;
  onOpenDirectory?: (path?: string) => void;
};

/** Bind the editor to the current target. A successful save precedes any independent analysis. */
export function WorkspaceDocument({
  workspacePath,
  conflict,
  onDisk,
  api,
  workspaceId,
  directory,
  projectPath,
  onOpenDirectory,
  onSaved,
  onConfigureOpenViking,
  ...props
}: Props) {
  const { path, state, t } = props;
  const selection = { workspaceId, directory, expectedProjectPath: projectPath, path };
  const readDisk = (signal: AbortSignal) =>
    api.file(workspaceId, directory, path, signal, projectPath);
  const [edition, reset] = React.useReducer((n: number) => n + 1, 0);
  const schedule = useRuleSchedule();
  const target = React.useContext(RuleContext).rules && requirementFor(path);
  const [indexing, setIndexing] = React.useState(false);
  const [notice, setNotice] = React.useState<NotificationNotice | null>(null);
  const relative = [projectPath, directory, path].filter((v) => v !== '.').join('/');
  const absolute = workspacePath.replace(/[\\/]+$/, '') + '/' + relative;
  const full = workspacePath.includes('\\') ? absolute.replaceAll('/', '\\') : absolute;
  const lifetime = React.useRef(0);
  React.useEffect(
    () => () => {
      lifetime.current++;
    },
    [],
  );
  async function copy() {
    const stamp = lifetime.current;
    try {
      await navigator.clipboard.writeText(full);
      if (stamp === lifetime.current) setNotice({ tone: 'success', text: t('copiedPath') });
    } catch {
      if (stamp === lifetime.current) setNotice({ tone: 'info', text: t('copyFailed') });
    }
  }
  const isRunning = useRunningDocuments();
  const documentKey = JSON.stringify([workspaceId, workspacePath, projectPath, directory, path]);
  const locked = isRunning(documentKey);
  const blocked =
    !!conflict || locked || props.readOnly || state.busy || state.text !== state.saved;
  return (
    <>
      {locked && !props.readOnly && <p role="status">{t('writingLocked')}</p>}
      {conflict && (
        <DraftConflict
          t={t}
          path={path}
          text={state.text}
          disk={conflict.text}
          locked={locked || state.busy}
          reload={async (signal) => {
            const { text } = await readDisk(signal);
            signal.throwIfAborted();
            if (isRunning(documentKey)) throw new AppError(workspaceErrors.fileChanged);
            onDisk(text);
            // Do not discard the draft against a version that the user never saw.
            if (text !== conflict.text || !conflict.exists)
              throw new AppError(workspaceErrors.fileChanged);
            props.onStateChange({
              text,
              saved: text,
              exists: true,
              mode: 'preview',
              busy: false,
              expectedBranch: state.expectedBranch,
            });
            reset();
          }}
        />
      )}
      <DocumentEditor
        key={edition}
        {...props}
        stage={api.stageImage}
        readImage={(source, signal) => api.readImage(selection, source, signal)}
        persist={async (draft, signal) => {
          try {
            return await saveDocument(api, selection, draft, signal);
          } catch (cause) {
            if (
              !signal.aborted &&
              cause instanceof AppError &&
              cause.code === workspaceErrors.fileChanged
            ) {
              try {
                const disk = await readDisk(signal);
                if (!signal.aborted) {
                  onDisk(disk.text);
                  if (draft.saved !== disk.text || draft.exists === false) return;
                }
              } catch {
                // Keep the original save error and draft even when the subsequent read fails.
              }
            }
            throw cause;
          }
        }}
        readOnly={locked || props.readOnly}
        saveAction={
          target ? (action) => <RuleActionButton t={t} kind="save" {...action} /> : undefined
        }
        onSaved={(text, parse) => {
          if (target)
            schedule(
              { workspaceId, directory, path: target, expectedProjectPath: projectPath },
              parse,
            );
          onSaved(text);
        }}
        moreActions={
          directory.startsWith('trace:')
            ? undefined
            : (close) => (
                <>
                  {state.exists !== false && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={blocked}
                      tooltip={blocked ? t('ovSaveFirst', { path: relative }) : undefined}
                      onClick={() => {
                        close();
                        setIndexing(true);
                      }}
                    >
                      <Icon size={16} kind="download" />
                      {t('ovImport')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    tooltip={full}
                    onClick={() => {
                      close();
                      void copy();
                    }}
                  >
                    <Icon kind="copy" size={16} />
                    {t('copyPath')}
                  </Button>
                  {onOpenDirectory && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        close();
                        onOpenDirectory(path);
                      }}
                    >
                      <Icon kind="folder" size={16} />
                      {t('showEntry')}
                    </Button>
                  )}
                </>
              )
        }
      />
      {indexing && (
        <FileIndexDialog
          api={api}
          selection={selection}
          t={t}
          close={() => setIndexing(false)}
          onConfigure={onConfigureOpenViking}
        />
      )}
      <Notification notice={notice} onDismiss={setNotice} />
    </>
  );
}
