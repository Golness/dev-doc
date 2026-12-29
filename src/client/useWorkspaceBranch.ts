import { useState, useEffect } from 'react';
import type { Api } from './api';
import type { Translate } from './locale';
import type { CreationContext, Snapshot } from '../shared/workspace';
import { errorText } from './errors';

// Toolbar, welcome shortcut and manual writing share one verified branch snapshot.
export function useWorkspaceBranch(
  api: Pick<Api, 'context'>,
  workspaceId: string,
  snapshot: Snapshot | undefined,
  t: Translate,
) {
  const [branch, setBranch] = useState<CreationContext>();
  const [branchError, setBranchError] = useState('');
  const [check, setCheck] = useState(0);
  useEffect(() => {
    if (!snapshot) return;
    const controller = new AbortController();
    setBranch(undefined);
    setBranchError('');
    void api
      .context(workspaceId, controller.signal)
      .then((context) => {
        if (controller.signal.aborted) return;
        if (context.snapshot.projectPath !== snapshot.projectPath)
          setBranchError(t('deskNotFound'));
        else setBranch(context);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setBranchError(errorText(cause, t));
      });
    return () => controller.abort();
  }, [snapshot, api, workspaceId, t, check]);
  useEffect(() => {
    const refresh = () => setCheck((value) => value + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  const candidate = branch?.existingDirectory;
  const matched =
    candidate &&
    !branch.ambiguous &&
    branch.snapshot.projectPath === snapshot?.projectPath &&
    snapshot.directories.filter((item) => item.path === candidate).length === 1
      ? candidate
      : '';
  return { branch, branchError, matched, refreshBranch: () => setCheck((value) => value + 1) };
}
