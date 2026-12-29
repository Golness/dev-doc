import {
  parseRuntime,
  parseDoctor,
  parseGeneralModels,
  type RuntimeStatus,
  type DoctorResult,
  type GeneralModel,
} from '../shared/openvikingManagement';
import { request } from './api';
import {
  parseOpenVikingSettings,
  parseOpenVikingCheck,
  parseImportStatus,
  parseImportSnapshot,
  parseStandards,
  type OpenVikingDraft,
  type ImportSelection,
  type ObservedRemoteFile,
} from '../shared/openviking';
/** Aborting a submission or poll releases its HTTP request, not an accepted Worker import. */
export const openVikingApi = {
  standards: async (signal: AbortSignal) =>
    parseStandards(await request({ operation: 'readStandards' }, signal)),
  runtime: async (signal: AbortSignal) =>
    parseRuntime(await request({ operation: 'runtimeOpenViking' }, signal)),
  start: async (signal: AbortSignal) =>
    parseRuntime(await request({ operation: 'startOpenViking' }, signal)),
  stop: async (signal: AbortSignal) =>
    parseRuntime(await request({ operation: 'stopOpenViking' }, signal)),
  doctor: async (settings: OpenVikingDraft, signal: AbortSignal) =>
    parseDoctor(await request({ operation: 'doctorOpenViking', settings }, signal)),
  models: async (signal: AbortSignal) =>
    parseGeneralModels(await request({ operation: 'openVikingModels' }, signal)),
  settings: async (signal: AbortSignal, purpose?: 'connection' | 'recovery') =>
    parseOpenVikingSettings(await request({ operation: 'readOpenViking', purpose }, signal)),
  save: async (settings: OpenVikingDraft, expectedRevision: string, signal: AbortSignal) =>
    parseOpenVikingSettings(
      await request({ operation: 'saveOpenViking', settings, expectedRevision }, signal),
    ),
  check: async (settings: OpenVikingDraft, signal: AbortSignal) =>
    parseOpenVikingCheck(await request({ operation: 'testOpenViking', settings }, signal)),
  status: async (selection: ImportSelection, signal: AbortSignal) =>
    parseImportSnapshot(await request({ operation: 'openVikingStatus', ...selection }, signal)),
  remove: async (selection: ImportSelection, target: ObservedRemoteFile, signal: AbortSignal) =>
    parseImportStatus(
      await request(
        {
          operation: 'removeOpenViking',
          ...selection,
          expectedUri: target.uri,
          expectedRevision: target.revision,
        },
        signal,
      ),
    ),
  import: async (selection: ImportSelection, expectedText: string, signal: AbortSignal) =>
    parseImportStatus(
      await request({ operation: 'importOpenViking', ...selection, expectedText }, signal),
    ),
};
export type OpenVikingApi = Pick<
  typeof openVikingApi,
  'settings' | 'save' | 'check' | 'status' | 'import' | 'remove'
> & {
  standards?: typeof openVikingApi.standards;
  runtime?: (signal: AbortSignal) => Promise<RuntimeStatus>;
  start?: (signal: AbortSignal) => Promise<RuntimeStatus>;
  stop?: (signal: AbortSignal) => Promise<RuntimeStatus>;
  doctor?: (settings: OpenVikingDraft, signal: AbortSignal) => Promise<DoctorResult>;
  models?: (signal: AbortSignal) => Promise<GeneralModel[]>;
};
