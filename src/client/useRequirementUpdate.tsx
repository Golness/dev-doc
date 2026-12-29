import { useRunningDocuments } from './documentActivity';
import { useRuleSchedule } from './ruleRuns';
import { transportErrors } from '../shared/errors/transport';
import { workspaceErrors } from '../shared/errors/workspace';
import { yxErrors } from '../shared/errors/yx';
import {
  ensureSyncAvailable,
  requirementDestination,
  type Destination,
  type UpdatePreview,
  type UpdateDialogState,
} from './requirementTarget';
import * as React from 'react';
import { type Api, request } from './api';
import type { DocumentDrafts } from './drafts';
import type { Translate } from './locale';
import { AppError, record, type Workspace, type CreationContext } from '../shared/workspace';
import { parseUpdatePreview, serialPattern } from '../shared/yunxiao';
import { errorText } from './errors';

/** Keep the chosen action bound to the exact files and branch shown for confirmation. */
export function useRequirementUpdate({
  workspace,
  serial,
  drafts,
  api,
  t,
  current,
  onUpdated,
}: {
  workspace: Workspace;
  serial: string;
  drafts: DocumentDrafts;
  api: Api;
  t: Translate;
  current?: Destination;
  onUpdated: (context: CreationContext, parse: boolean) => void;
}) {
  const send = api.request ?? request;
  const running = useRunningDocuments();
  const schedule = useRuleSchedule();
  const [dialog, setDialog] = React.useState<UpdateDialogState>();
  const requestOwner = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => requestOwner.current?.abort(), []);
  function checkDrafts({ projectPath, directory, path }: Destination) {
    ensureSyncAvailable(drafts, workspace, { projectPath, directory, path }, running);
  }
  async function run(preview?: UpdatePreview, parse = true) {
    if (requestOwner.current) return;
    const controller = new AbortController();
    requestOwner.current = controller;
    const { signal } = controller;
    setDialog(preview ? { step: 'saving', preview } : { step: 'checking' });
    try {
      if (preview) {
        const latest = await api.context(workspace.id, signal);
        signal.throwIfAborted();
        requirementDestination(latest, preview.destination);
        checkDrafts(preview.destination);
        const response = record(
          await send(
            {
              operation: 'updateRequirement',
              ...preview.target,
              expectedRevision: preview.expectedRevision,
            },
            signal,
          ),
        );
        if (response.path !== preview.destination.path)
          throw new AppError(transportErrors.invalidResponse);
        signal.throwIfAborted();
        setDialog(undefined);
        schedule(
          {
            workspaceId: workspace.id,
            directory: preview.destination.directory,
            path: preview.destination.path,
            expectedProjectPath: preview.destination.projectPath,
          },
          preview.parse,
        );
        onUpdated(latest, preview.parse);
        return;
      }
      if (!serialPattern.test(serial)) throw new AppError(yxErrors.number);
      const context = await api.context(workspace.id, signal);
      signal.throwIfAborted();
      if (context.ambiguous) throw new AppError(workspaceErrors.locateAmbiguous);
      const destination = requirementDestination(context, current);
      if (!destination) throw new AppError(yxErrors.notImported);
      const { branch, directory, projectPath } = destination;
      checkDrafts(destination);
      const target = {
        workspaceId: workspace.id,
        serial,
        branch,
        directory,
        expectedProjectPath: projectPath,
      };
      const metadata = parseUpdatePreview(
        await send({ operation: 'prepareRequirementUpdate', ...target }, signal),
      );
      signal.throwIfAborted();
      setDialog({ step: 'ready', preview: { target, destination, parse, ...metadata } });
    } catch (cause) {
      if (!signal.aborted)
        setDialog({
          step: 'failed',
          message: errorText(cause, t),
          parse: preview?.parse ?? parse,
          preview,
        });
    } finally {
      if (requestOwner.current === controller) requestOwner.current = null;
    }
  }
  function close() {
    if (dialog?.step === 'saving') return;
    requestOwner.current?.abort();
    requestOwner.current = null;
    setDialog(undefined);
  }
  return {
    start: (parse: boolean) => {
      if (current && !dialog) void run(undefined, parse);
    },
    dialog,
    close,
    retry: () => {
      if (dialog?.step === 'failed') void run(undefined, dialog.parse);
    },
    confirm: () => {
      if (dialog?.step === 'ready') void run(dialog.preview);
    },
  };
}
