import { ovErrors } from '../shared/errors/ov';
import type { OpenVikingCheck } from '../shared/openviking';
import type { RuntimeStatus } from '../shared/openvikingManagement';
import type { Translate } from './locale';

/** Service readiness takes precedence over stale local process metadata. */
export function runtimePresentation(
  mode: 'remote' | 'managed',
  ready: boolean,
  operation: string,
  runtime: RuntimeStatus | undefined,
  configured: boolean,
  check: OpenVikingCheck | undefined,
): { state: Parameters<Translate>[0]; statusTone: 'success' | 'error' | 'warning' | undefined } {
  const remote = (): Parameters<Translate>[0] => {
    if (!check) return 'ovRuntimeUnknown';
    if (ready) return 'ovServiceReady';
    if (check.health) return 'ovNotReady';
    return 'ovRuntimeFailed';
  };
  const local = (): Parameters<Translate>[0] => {
    if (ready) return 'ovServiceReady';
    if (operation === 'start' || runtime?.starting) return 'ovRuntimeStarting';
    if ([ovErrors.notInstalled, ovErrors.pythonNotFound].some((code) => code === runtime?.error))
      return 'ovNotInstalled';
    if (runtime?.error) return 'ovRuntimeFailed';
    if (!configured) return 'ovConfigurationRequired';
    if (runtime?.running) return 'ovNotReady';
    if (check) return remote();
    if (runtime?.version) return 'ovRuntimeStopped';
    return 'ovRuntimeUnknown';
  };
  const state = mode === 'remote' ? remote() : local();
  if (state === 'ovServiceReady') return { state, statusTone: 'success' };
  if (state === 'ovRuntimeFailed' || state === 'ovNotInstalled')
    return { state, statusTone: 'error' };
  if (state === 'ovRuntimeStarting' || state === 'ovNotReady')
    return { state, statusTone: 'warning' };
  return { state, statusTone: undefined };
}
