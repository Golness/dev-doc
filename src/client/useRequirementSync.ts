import { ensureSyncAvailable } from './requirementTarget';
import { useRunningDocuments } from './documentActivity';
import { useRuleSchedule } from './ruleRuns';
import { transportErrors } from '../shared/errors/transport';
import { workspaceErrors } from '../shared/errors/workspace';
import { yxErrors } from '../shared/errors/yx';
import { requirementPath } from '../shared/documentNames';
import * as React from 'react';
import { request, type Api } from './api';
import {
  AppError,
  record,
  type Workspace,
  type CreationContext,
  type CreatedDirectory,
} from '../shared/workspace';
import {
  parseRequirement,
  serialPattern,
  importedRequirement,
  sidecarNames,
} from '../shared/yunxiao';
import { useRequirementUpdate } from './useRequirementUpdate';
import { requirementDestination, type Destination } from './requirementTarget';
import { errorText } from './errors';
import type { DocumentDrafts } from './drafts';
import type { Translate } from './locale';

type Requirement = ReturnType<typeof parseRequirement>;
type Creation = {
  step: 'prompt' | 'form';
  context: CreationContext;
  item: Requirement;
  parse: boolean;
  title: string;
  createBranch: boolean;
};
const MAX_SUMMARY_BYTES = 160;
function summary(subject: string) {
  let value = '';
  for (const c of subject.replace(/[^\p{L}\p{M}\p{N}-]/gu, '')) {
    if (new TextEncoder().encode(value + c).length > MAX_SUMMARY_BYTES) break;
    value += c;
  }
  return value;
}
export interface SyncProps {
  workspace: Workspace;
  api: Api;
  t: Translate;
  drafts: DocumentDrafts;
  onClose: () => void;
  onComplete: (context: CreationContext, updated: boolean, parse: boolean, auto?: boolean) => void;
  onTake?: () => void;
  onManual?: () => void;
  selected?: { directory: string; project: string };
  onSettings: (tab: 'yunxiao' | 'openViking' | 'basic') => void;
  current?: Destination & { hasRaw: boolean; complete: boolean };
}
export function useRequirementSync({
  workspace,
  api,
  t,
  drafts,
  onComplete,
  selected,
  current,
}: SyncProps) {
  const send = api.request ?? request;
  const [link, setLink] = React.useState<string>();
  type Created = CreatedDirectory & { project: string };
  const [retry, setRetry] = React.useState<{
    item: Requirement;
    parse: boolean;
    created: Created;
  }>();
  const running = useRunningDocuments();
  const schedule = useRuleSchedule();
  const [automatic, setAutomatic] = React.useState(false);
  const [serial, setSerial] = React.useState('');
  const [creation, setCreation] = React.useState<Creation>();
  const [reading, setReading] = React.useState(!!current?.hasRaw);
  const [readError, setReadError] = React.useState('');
  const [linked, setLinked] = React.useState(false);
  const [imported, setImported] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const owner = React.useRef<AbortController | null>(null);
  const id = React.useId();
  React.useEffect(
    () => () => {
      owner.current?.abort();
      owner.current = null;
    },
    [],
  );
  React.useEffect(() => {
    if (!current?.hasRaw) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api
      .file(workspace.id, current.directory, sidecarNames.raw, signal, current.projectPath)
      .then(({ text }) => importedRequirement(text))
      .catch((cause) => {
        if (!signal.aborted) setReadError(errorText(cause, t));
        return undefined;
      })
      .then((value) => {
        if (signal.aborted) return;
        setLink(value?.link);
        setLinked(!!value);
        setSerial(value?.serial ?? '');
        setImported(current.complete && !!value);
        setReading(false);
      });
    return () => controller.abort();
  }, [current, api, workspace.id, t]);
  async function pull(parse: boolean, item?: Requirement, created?: Created, forceCreate = false) {
    if (owner.current || reading) return;
    const controller = new AbortController();
    owner.current = controller;
    const { signal } = controller;
    setCreation(undefined);
    setBusy(true);
    setError('');
    try {
      if (!serialPattern.test(serial)) throw new AppError(yxErrors.number);
      const workspaceId = workspace.id;
      const context = await api.context(workspaceId, signal);
      signal.throwIfAborted();
      if (!forceCreate && context.ambiguous) throw new AppError(workspaceErrors.locateAmbiguous);
      const {
        branch,
        identity,
        existingDirectory: directory,
        snapshot: { projectPath },
      } = context;
      if (current) requirementDestination(context, current);
      if (
        !created &&
        !forceCreate &&
        selected &&
        (projectPath !== selected.project || directory !== selected.directory)
      )
        throw new AppError(workspaceErrors.gitChanged);
      if (
        created &&
        (projectPath !== created.project ||
          branch !== created.branch ||
          directory !== created.directory ||
          !identity)
      )
        throw new AppError(workspaceErrors.gitChanged);
      if (!identity && !context.canCreateBranch)
        throw new AppError(workspaceErrors.branchUnavailable);
      const requirement =
        item ??
        parseRequirement(
          await send({ operation: 'lookupRequirement', workspaceId, serial }, signal),
        );
      signal.throwIfAborted();
      if (forceCreate || !branch || !identity || !directory) {
        const title = summary(requirement.subject);
        setCreation({
          step: forceCreate ? 'form' : 'prompt',
          item: requirement,
          parse,
          context,
          title,
          createBranch:
            !!directory ||
            context.ambiguous ||
            !identity ||
            (context.canCreateBranch && identity.title !== title),
        });
        return;
      }
      const path = requirementPath(identity.title);
      ensureSyncAvailable(drafts, workspace, { projectPath, directory, path }, running);
      const response = record(
        await send(
          {
            operation: 'pullRequirement',
            workspaceId,
            serial,
            branch,
            directory,
            expectedProjectPath: projectPath,
            ...requirement,
          },
          signal,
        ),
      );
      if (response.path !== path) throw new AppError(transportErrors.invalidResponse);
      signal.throwIfAborted();
      if (!automatic || !parse)
        schedule({ workspaceId, directory, path, expectedProjectPath: projectPath }, parse);
      setRetry(undefined);
      onComplete(context, false, parse, automatic && parse);
    } catch (cause) {
      if (!signal.aborted) {
        if (created && item) setRetry({ created, item, parse });
        setError(errorText(cause, t));
      }
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        owner.current = null;
      }
    }
  }
  const update = useRequirementUpdate({
    workspace,
    api,
    t,
    serial,
    drafts,
    current,
    onUpdated: (context, parse) => onComplete(context, true, parse),
  });
  const disabled = busy || reading || !serial || !!retry;
  function submit(parse: boolean) {
    if (disabled) return;
    if (imported) update.start(parse);
    else void pull(parse);
  }

  return {
    automatic,
    setAutomatic,
    id,
    link,
    linked,
    imported,
    creation,
    setCreation,
    serial,
    setSerial,
    readError,
    reading,
    busy,
    disabled,
    error,
    setError,
    retry,
    setRetry,
    pull,
    submit,
    update,
  };
}
