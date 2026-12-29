import { stageImage } from './draftImages';
import { transportErrors } from '../shared/errors/transport';
import { isRemoteYunxiaoOperation } from '../shared/yunxiao';
import { readResponse } from '../shared/response';
import { testSubagent, testDelegation } from './agentRequests';
import { parseDelegationProviders } from '../shared/delegation';
import { promptTimeoutMs } from '../shared/agentRun';
import { parseModelCatalog } from '../shared/agentModels';
import {
  HOST_API_PATH,
  HOST_REQUEST_TIMEOUT_MS,
  JSON_RESPONSE_BYTES,
  YUNXIAO_REQUEST_TIMEOUT_MS,
} from '../shared/protocol';
import {
  IMAGE_WIRE_LIMIT,
  parseImage,
  parseImageStored,
  type ImageSelection,
} from '../shared/images';
import { parseSettings, type HostConfig } from '../shared/settings';
import { parseFiles, parseFile, verifyEntryChange } from '../shared/files';
import {
  AppError,
  parseCatalog,
  parseSnapshot,
  parseContext,
  parseCreated,
  record,
  type Command,
  type CreationInput,
} from '../shared/workspace';

/**
 * Writing and remote requests have separate timeouts. Raster replies include Base64 overhead.
 * The caller validates the returned JSON. Abort ends waiting, but cannot roll back a Worker
 * mutation that has already started; refresh state before retrying an uncertain write.
 */
export async function request(command: Command, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(HOST_API_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(
        command.operation === 'optimizeWriting' || command.operation === 'applicableRules'
          ? promptTimeoutMs
          : isRemoteYunxiaoOperation(command.operation) || command.operation === 'testYunxiao'
            ? YUNXIAO_REQUEST_TIMEOUT_MS
            : HOST_REQUEST_TIMEOUT_MS,
      ),
    ]),
  });
  const value = await readResponse(
    response,
    command.operation === 'readImage' ? IMAGE_WIRE_LIMIT : JSON_RESPONSE_BYTES,
    'host',
  );
  signal.throwIfAborted();
  return value;
}

/** Validated UI operations; directory arguments are relative to the saved document root. */
export const api = {
  request,
  stageImage,
  testSubagent,
  testDelegation,
  delegationProviders: async (signal: AbortSignal) =>
    parseDelegationProviders(await request({ operation: 'readDelegationProviders' }, signal)),
  agentModels: async (signal: AbortSignal) =>
    parseModelCatalog(await request({ operation: 'readAgentModels' }, signal)),
  putImage: async (selection: ImageSelection, base64: string, signal: AbortSignal) =>
    parseImageStored(await request({ ...selection, operation: 'putImage', base64 }, signal)),
  readImage: async (selection: ImageSelection, source: string, signal: AbortSignal) =>
    parseImage(await request({ ...selection, operation: 'readImage', source }, signal)),
  settings: async (signal: AbortSignal) =>
    parseSettings(await request({ operation: 'readSettings' }, signal)),
  saveSettings: async (settings: HostConfig, expected: HostConfig, signal: AbortSignal) =>
    parseSettings(await request({ operation: 'saveSettings', settings, expected }, signal)),
  changeEntry: async (input: import('../shared/workspace').EntryRequest, signal: AbortSignal) =>
    verifyEntryChange(await request(input, signal), input.path),
  files: async (workspaceId: string, directory: string, signal: AbortSignal) =>
    parseFiles(await request({ operation: 'listFiles', workspaceId, directory }, signal)),
  file: async (
    workspaceId: string,
    directory: string,
    path: string,
    signal: AbortSignal,
    expectedProjectPath: string,
    expectedBranch?: string,
  ) =>
    parseFile(
      await request(
        { operation: 'readFile', workspaceId, directory, path, expectedProjectPath },
        signal,
      ),
    ),
  /**
   * Compare against the original expectedText and expectedProjectPath before committing.
   * An explicit null baseline requires branch-guarded, exclusive creation of a missing document.
   * A conflict preserves the current server file; cancellation is not a rollback receipt.
   */
  writeFile: async (
    workspaceId: string,
    directory: string,
    path: string,
    text: string,
    expectedText: string | null,
    signal: AbortSignal,
    expectedProjectPath: string,
    expectedBranch?: string,
  ) =>
    parseFile(
      await request(
        {
          operation: 'writeFile',
          workspaceId,
          directory,
          path,
          text,
          expectedText,
          ...(expectedBranch !== undefined ? { expectedBranch } : {}),
          expectedProjectPath,
        },
        signal,
      ),
    ),
  context: async (workspaceId: string, signal: AbortSignal) =>
    parseContext(await request({ operation: 'creationContext', workspaceId }, signal)),
  create: async (workspaceId: string, input: CreationInput, signal: AbortSignal) =>
    parseCreated(await request({ operation: 'createDirectory', workspaceId, input }, signal)),
  catalog: async (sessionId: string | undefined, signal: AbortSignal) =>
    parseCatalog(
      await request({ operation: 'catalog', ...(sessionId ? { sessionId } : {}) }, signal),
    ),
  inspect: async (workspaceId: string, signal: AbortSignal) =>
    parseSnapshot(await request({ operation: 'inspect', workspaceId }, signal)),
  save: async (workspaceId: string, projectPath: string, signal: AbortSignal) =>
    parseSnapshot(await request({ operation: 'setProjectPath', workspaceId, projectPath }, signal)),
  /** Success acknowledges file-manager process startup, not a visible window or its lifetime. */
  open: async (
    workspaceId: string,
    directory: string,
    signal: AbortSignal,
    entry?: { path: string; expectedProjectPath: string },
  ) => {
    if (
      record(
        await request(
          { operation: 'openDirectory', workspaceId, directory, ...(entry ? { entry } : {}) },
          signal,
        ),
      ).opened !== true
    ) {
      throw new AppError(transportErrors.invalidResponse);
    }
  },
};

export type Api = Omit<typeof api, 'changeEntry' | 'stageImage' | 'request'> &
  Partial<Pick<typeof api, 'changeEntry' | 'stageImage' | 'request'>> & {
    listDirectories?: import('./directoryBrowser').ListDirectories;
  };
