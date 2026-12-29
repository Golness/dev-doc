import { useRunningDocuments } from './documentActivity';
import { useTaskIndicators } from './WorkspaceTasks';
import type { Api } from './api';
import type { DocumentDrafts } from './drafts';
import { saveDocument } from './saveDocument';
import { errorText } from './errors';
import * as React from 'react';
import type { Translate } from './locale';
import type { Workspace } from '../shared/workspace';
import { TabManager } from './TabManager';
import { TabStrip } from './TabStrip';
import { Button } from './Controls';
import { Modal } from './Modal';
import type { WorkTabs, WorkTab } from './workTabs';

export function RequirementTabs({
  model,
  managing,
  dismiss,
  api,
  drafts,
  workspaces,
  locked,
  onActivate,
  t,
}: {
  managing: boolean;
  dismiss: () => void;
  api: Api;
  drafts: DocumentDrafts;
  model: WorkTabs;
  workspaces: Workspace[];
  locked: boolean;
  onActivate: (tab?: WorkTab) => void;
  t: Translate;
}) {
  const running = useRunningDocuments();
  const [outcomes, setOutcomes] = React.useState(new Map<string, string>());
  const activity = useTaskIndicators(t);
  React.useSyncExternalStore(drafts.subscribe, drafts.snapshot);
  const [blocked, setBlocked] = React.useState<WorkTab>();
  const [busy, setBusy] = React.useState(false);
  const [discard, setDiscard] = React.useState(false);
  const [failure, setFailure] = React.useState('');
  const owner = React.useRef<AbortController>(undefined);
  React.useEffect(() => () => owner.current?.abort(), []);
  function cancel() {
    setBlocked(undefined);
    setOutcomes(new Map());
    setDiscard(false);
    setFailure('');
  }
  async function finish(tab: WorkTab, save: boolean) {
    if (busy || locked || owner.current) return;
    const controller = new AbortController();
    owner.current = controller;
    const { workspaceId, root, project, directory } = tab;
    setBusy(true);
    setFailure('');
    let failedPath = '';
    try {
      const paths = model.dirty(tab);
      if (!save) {
        // A blocked discard must leave the entire selection intact.
        const protectedPath = paths.find((name) =>
          running(JSON.stringify([workspaceId, root, project, directory, name])),
        );
        if (protectedPath) {
          setFailure(protectedPath + ' · ' + t('writingLocked'));
          return;
        }
      }
      if (save) {
        setOutcomes(
          (old) => new Map([...old, ...paths.map((path) => [path, t('batchPending')] as const)]),
        );
        const catalog = await api.catalog(undefined, controller.signal);
        if (!catalog.workspaces.some((item) => item.id === workspaceId && item.path === root)) {
          setFailure(t('deskNotFound'));
          return;
        }
      }
      for (const path of paths) {
        failedPath = path;
        const key = JSON.stringify([workspaceId, root, project, directory, path]);
        const draft = drafts.get(key);
        if (!draft) continue;
        if (running(key)) {
          if (save) setOutcomes((old) => new Map(old).set(path, t('batchFailed')));
          setFailure(path + ' · ' + t('writingLocked'));
          return;
        }
        if (save)
          await saveDocument(
            api,
            { workspaceId, directory, expectedProjectPath: project, path },
            draft,
            controller.signal,
          );
        if (controller.signal.aborted) return;
        if (drafts.get(key) !== draft) {
          if (save) setOutcomes((old) => new Map(old).set(path, t('batchFailed')));
          setFailure(path + ' · ' + t('entryProtected'));
          model.refresh(tab.id);
          return;
        }
        drafts.discard(key);
        if (save) setOutcomes((old) => new Map(old).set(path, t('documentSaved')));
      }
      if (model.dirty(tab).length) {
        setFailure(t('entryProtected'));
        model.refresh(tab.id);
        return;
      }
      cancel();
      const next = model.close(tab.id);
      if (model.current === tab.id) onActivate(next);
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (save && failedPath)
          setOutcomes((old) => new Map(old).set(failedPath, t('batchFailed')));
        setFailure(failedPath + ' ' + errorText(cause, t));
        model.refresh(tab.id);
      }
    } finally {
      drafts.flush();
      owner.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const items = model.tabs.map((tab) => {
    const title = workspaces.find((w) => w.id === tab.workspaceId && w.path === tab.root)?.title;
    return {
      id: tab.id,
      label:
        tab.directory
          .split('/')
          .at(-1)
          ?.replace(/^\d{4}-\d\d-\d\d-/, '') || tab.directory,
      tag: title?.split(/[-_]/).at(-1)?.slice(0, 6).toUpperCase(),
      pinned: tab.pinned,
      status: activity.get(tab.id)?.label,
      changed: !!model.dirty(tab).length,
      detail: [tab.root, tab.project, tab.directory].join('/'),
    };
  });
  const close = (id: string) => {
    const tab = model.tabs.find((item) => item.id === id);
    if (!tab) return;
    if (model.dirty(tab).length) {
      setBlocked(tab);
      return;
    }
    const next = model.close(id);
    if (id === model.current) onActivate(next);
  };
  return (
    <>
      {managing && (
        <TabManager
          t={t}
          items={items}
          current={model.current}
          disabled={locked}
          dismiss={dismiss}
          onClose={close}
          onPin={model.pin}
          onSelect={(id) => onActivate(model.tabs.find((tab) => tab.id === id))}
        />
      )}
      <TabStrip
        compact
        label={t('deskTabs')}
        items={items}
        current={model.current}
        disabled={locked}
        closeLabel={t('deskClose')}
        pinLabel={(pinned) => t(pinned ? 'deskUnpin' : 'deskPin')}
        onPin={model.pin}
        onMove={model.move}
        onSelect={(id) => onActivate(model.tabs.find((tab) => tab.id === id))}
        onClose={close}
      />
      {blocked && (
        <Modal
          key={discard ? 'discard' : 'keep'}
          size={discard ? 'compact' : 'default'}
          title={t(discard ? 'discardAllConfirm' : 'deskKeep')}
          t={t}
          busy={busy}
          onClose={() => (discard ? setDiscard(false) : cancel())}
          footer={
            <>
              <Button
                disabled={busy}
                data-initial-focus
                onClick={() => (discard ? setDiscard(false) : cancel())}
              >
                {t('cancel')}
              </Button>
              <Button
                disabled={busy}
                tone="danger"
                onClick={() => (discard ? void finish(blocked, false) : setDiscard(true))}
              >
                {t('discardAll')}
              </Button>
              {!discard && (
                <Button
                  disabled={busy || !model.available(blocked)}
                  variant="primary"
                  onClick={() => void finish(blocked, true)}
                >
                  {t(busy ? 'entrySaving' : outcomes.size ? 'retryRemaining' : 'saveAll')}
                </Button>
              )}
            </>
          }
        >
          {failure && <p role="alert">{failure}</p>}
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              onActivate(blocked);
              cancel();
            }}
          >
            {t('deskOpen')}
          </Button>
          <strong>{blocked.directory}</strong>
          <ul>
            {[...new Set([...outcomes.keys(), ...model.dirty(blocked)])].map((path) => (
              <li key={path}>
                {path} {outcomes.get(path)}
              </li>
            ))}
          </ul>
        </Modal>
      )}
    </>
  );
}
