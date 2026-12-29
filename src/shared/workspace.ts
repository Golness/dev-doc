import { parseTraceRequest, parseTraceCaseCommand, type TraceRequest } from './trace';
import { parseDeliveryCommand, type DeliveryCommand } from './delivery';
import { count } from './agentValues';
import { parseCodingCommand, type CodingCommand } from './coding';
import { parsePlanCommand, type TaskPlanCommand } from './taskPlan';
import { parseSolutionCommand, type SolutionCommand } from './solution';
import { isCode } from './ruleCatalog';
import type { DelegationBackend } from './delegation';
import { transportErrors } from './errors/transport';
import { DOCUMENT_TEXT_BYTES, MAX_WORKSPACES } from './protocol';
import { parseClientDefaults, type ClientDefaults } from './defaults';
import {
  parseProbeInput,
  parseDelegationProbe,
  type ProbeInput,
  type DelegationProbeInput,
} from './agentProbe';
import { parseAgentCommand, type AgentCommand } from './agentJobs';
import { parseWriting, type WritingInput } from './writing';
import { validSkill } from './prompts';
import { parseYunxiao, type YunxiaoCommand } from './yunxiao';
import { parseImageCommand, type ImageCommand } from './images';
import { parseOpenVikingCommand, type OpenVikingCommand } from './openviking';
import { AppError } from './errors';
import { fields, record, string } from './commandFields';
export { fields, record, string } from './commandFields';
export { AppError } from './errors';
import { parseSettings, type HostConfig } from './settings';
/** Closed Host/Worker contracts; every external JSON value is validated before use. */
import { isBranchKind, type BranchKind } from './branch';
const MAX_DIRECTORY_ENTRIES = 4096;
const MAX_GIT_DEVELOPER_CHARS = 4096;
export const DEFAULT_PROJECT_PATH = 'docs';

export interface Directory {
  /** Leaf name for display; it is not necessarily unique across developers. */
  name: string;
  /** Slash-separated path relative to Snapshot.projectPath, never the workspace root. */
  path: string;
}
/** A read result; inspecting a missing document root does not create it. */
export interface Snapshot {
  kind: 'snapshot';
  /** Saved directory relative to the registered workspace; defaults to docs. */
  projectPath: string;
  exists: boolean;
  directories: Directory[];
}
/** Host registry identity; the browser cannot use path to authorize Worker operations. */
export interface Workspace {
  id: string;
  title: string;
  path: string;
}
export interface Catalog {
  recoveryScope?: string;
  defaults?: ClientDefaults;
  workspaces: Workspace[];
  /** Workspace containing the requested session; null means no registered match. */
  currentWorkspaceId: string | null;
}
/** Draft values plus the server snapshot against which creation must be checked. */
export interface CreationInput {
  /** One directory segment, independent of the caller's authenticated identity. */
  developer: string;
  /** Calendar date in YYYY-MM-DD format, with a year from 1970 through 9999. */
  date: string;
  title: string;
  createBranch: boolean;
  branchKind: BranchKind;
  /** Echo the context branch; null also represents detached HEAD or no repository. */
  expectedBranch: string | null;
  /** Echo the context commit ID; null includes repositories without a first commit. */
  expectedHead: string | null;
  /** Echo the saved path; a mismatch rejects a draft prepared against older settings. */
  expectedProjectPath: string;
}
/** Identity parsed from supported branch names; legacy names may omit the developer. */
export interface BranchIdentity {
  branchKind: BranchKind | null;
  developer: string | null;
  date: string;
  title: string;
}
/** Read-only creation/locate preflight; obtaining it never creates a branch or directory. */
export interface CreationContext {
  kind: 'context';
  snapshot: Snapshot;
  repository: boolean;
  branch: string | null;
  head: string | null;
  /** Host default, then the Worker's branch developer or Git user.name, then empty. */
  developer: string;
  /** Requires a committed, attached HEAD at the repository root with no Git operation in progress. */
  canCreateBranch: boolean;
  identity: BranchIdentity | null;
  /** Unique matching path relative to snapshot.projectPath; null is not proof of absence. */
  existingDirectory: string | null;
  /** Multiple matches require user intervention rather than choosing the first directory. */
  ambiguous: boolean;
  candidates?: string[];
}
/** Confirms directory creation; later refresh or transport failure does not undo it. */
export interface CreatedDirectory {
  kind: 'created';
  /** Path relative to the configured document root. */
  directory: string;
  branch: string | null;
  branchCreated: boolean;
}
/** Browser requests carry registry IDs; canonical absolute paths are supplied only by Host. */
export type RuleAction =
  | { action: 'read' | 'view' | 'parse' | 'auto' }
  | { action: 'keep'; token: string }
  | { action: 'adopt'; token: string; accepted?: string[] }
  | { action: 'confirm' | 'unmatch'; codes: string[]; revision: string; libraryRevision: string }
  | { action: 'add' | 'remove' | 'clean' | 'inspect'; codes: string[] };
export type RuleCommand = {
  operation: 'applicableRules';
  workspaceId: string;
  directory: string;
  path: string;
  expectedProjectPath: string;
} & RuleAction;
export type EntryChange =
  | { action: 'createFile' | 'createFolder' | 'deleteFolder' }
  | { action: 'renameFolder'; name: string }
  | { action: 'renameFile'; name: string; expected: string }
  | { action: 'deleteFile'; expected: string };

export interface EntryRequest {
  operation: 'changeEntry';
  workspaceId: string;
  directory: string;
  path: string;
  expectedProjectPath: string;
  change: EntryChange;
}

function entryChange(value: unknown): EntryChange {
  const edit = record(value);
  const action = edit.action;
  if (action === 'renameFolder') {
    fields(edit, ['action', 'name']);
    return { action, name: string(edit.name) };
  }
  if (action === 'createFile' || action === 'createFolder' || action === 'deleteFolder') {
    fields(edit, ['action']);
    return { action };
  }
  if (
    typeof edit.expected === 'string' &&
    new TextEncoder().encode(edit.expected).length <= 256 * 1024
  ) {
    if (action === 'renameFile') {
      fields(edit, ['action', 'name', 'expected']);
      return { action, name: string(edit.name), expected: edit.expected };
    }
    if (action === 'deleteFile') {
      fields(edit, ['action', 'expected']);
      return { action, expected: edit.expected };
    }
  }
  throw new AppError(transportErrors.invalidInput);
}
import { skillAction, type SkillCommand } from './skills';
export type Command =
  | SkillCommand
  | EntryRequest
  | RuleCommand
  | CodingCommand
  | TaskPlanCommand
  | DeliveryCommand
  | SolutionCommand
  | ({ operation: 'optimizeWriting' } & WritingInput)
  | { operation: 'listPromptSkills'; workspaceId: string }
  | { operation: 'previewPromptSkill'; workspaceId: string; name: string }
  | ({ operation: 'testSubagent' } & ProbeInput)
  | ({ operation: 'testDelegation' } & DelegationProbeInput)
  | AgentCommand
  | YunxiaoCommand
  | ImageCommand
  | OpenVikingCommand
  | { operation: 'readAgentModels' }
  | { operation: 'readDelegationProviders' }
  | { operation: 'readSettings' }
  | { operation: 'saveSettings'; settings: HostConfig; expected: HostConfig }
  | { operation: 'listFiles'; workspaceId: string; directory: string }
  | {
      operation: 'readFile';
      workspaceId: string;
      directory: string;
      path: string;
      expectedProjectPath: string;
    }
  | {
      operation: 'writeFile';
      workspaceId: string;
      directory: string;
      path: string;
      text: string;
      expectedText: string | null;
      expectedBranch?: string;
      expectedProjectPath: string;
    }
  | { operation: 'creationContext'; workspaceId: string }
  | TraceRequest
  | ReturnType<typeof parseTraceCaseCommand>
  | { operation: 'createDirectory'; workspaceId: string; input: CreationInput }
  | { operation: 'catalog'; sessionId?: string }
  | { operation: 'deliveryOverview'; workspaceId: string; after: number }
  | { operation: 'inspect'; workspaceId: string }
  | { operation: 'setProjectPath'; workspaceId: string; projectPath: string }
  | {
      operation: 'openDirectory';
      workspaceId: string;
      directory: string;
      entry?: { path: string; expectedProjectPath: string };
    };

function ruleIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 4096 ||
    !value.every(isCode) ||
    new Set(value).size !== value.length
  )
    throw new AppError(transportErrors.invalidInput);
  return value;
}

/** Validate the closed browser command envelope before resolving registry authority. */
export function parseCommand(
  value: unknown,
  extraBackends?: readonly DelegationBackend[],
): Command {
  const input = record(value);
  if (input.operation === 'startDiagnosis') return parseTraceRequest(input);
  if (input.operation === 'traceCase') return parseTraceCaseCommand(input);
  if (input.operation === 'testSubagent') {
    return { operation: 'testSubagent', ...parseProbeInput(input) };
  }
  if (input.operation === 'testDelegation') {
    return { operation: 'testDelegation', ...parseDelegationProbe(input, extraBackends) };
  }
  const agent = parseAgentCommand(input);
  if (agent) return agent;
  const yx = parseYunxiao(input);
  if (yx) return yx;
  const image = parseImageCommand(input);
  if (image) return image;
  const openViking = parseOpenVikingCommand(input);
  if (openViking) return openViking;
  if (input.operation === 'catalog') {
    fields(input, ['operation', 'sessionId']);
    return {
      operation: 'catalog',
      ...(input.sessionId === undefined ? {} : { sessionId: string(input.sessionId) }),
    };
  }
  if (input.operation === 'readAgentModels' || input.operation === 'readDelegationProviders') {
    fields(input, ['operation']);
    return { operation: input.operation };
  }
  if (input.operation === 'readSettings') {
    fields(input, ['operation']);
    return { operation: 'readSettings' };
  }
  if (input.operation === 'saveSettings') {
    fields(input, ['operation', 'settings', 'expected']);
    return {
      operation: 'saveSettings',
      settings: parseSettings(input.settings),
      expected: parseSettings(input.expected),
    };
  }
  const workspaceId = string(input.workspaceId);
  switch (input.operation) {
    case 'delivery':
      return parseDeliveryCommand(input);
    case 'deliveryOverview':
      fields(input, ['operation', 'workspaceId', 'after']);
      return { operation: 'deliveryOverview', workspaceId, after: count(input.after) };
    case 'coding':
      return parseCodingCommand(input);
    case 'taskPlan':
      return parsePlanCommand(input);
    case 'solution':
      return parseSolutionCommand(input);
    case 'applicableRules': {
      const keys = [
        'operation',
        'workspaceId',
        'directory',
        'path',
        'expectedProjectPath',
        'action',
      ];
      const identity = {
        workspaceId,
        directory: string(input.directory),
        path: string(input.path),
        expectedProjectPath: string(input.expectedProjectPath),
      };
      const { action } = input;
      if (action === 'adopt' || action === 'keep') {
        fields(input, [...keys, 'token', ...(action === 'adopt' ? ['accepted'] : [])]);
        const token = input.token;
        if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token))
          throw new AppError(transportErrors.invalidInput);
        if (action === 'adopt' && 'accepted' in input)
          return {
            operation: input.operation,
            ...identity,
            action,
            token,
            accepted: ruleIds(input.accepted),
          };
        return { operation: input.operation, ...identity, action, token };
      }
      if (action === 'read' || action === 'view' || action === 'auto' || action === 'parse') {
        fields(input, keys);
        return { operation: input.operation, ...identity, action };
      }
      fields(input, [
        ...keys,
        'codes',
        ...(action === 'confirm' || action === 'unmatch' ? ['revision', 'libraryRevision'] : []),
      ]);
      if (
        action !== 'inspect' &&
        action !== 'confirm' &&
        action !== 'unmatch' &&
        action !== 'add' &&
        action !== 'remove' &&
        action !== 'clean'
      )
        throw new AppError(transportErrors.invalidInput);
      const codes = ruleIds(input.codes);
      if (action === 'confirm' || action === 'unmatch') {
        const { revision, libraryRevision } = input;
        if (
          typeof revision !== 'string' ||
          typeof libraryRevision !== 'string' ||
          !/^[a-f0-9]{64}$/.test(revision) ||
          !/^[a-f0-9]{64}$/.test(libraryRevision)
        )
          throw new AppError(transportErrors.invalidInput);
        return {
          operation: input.operation,
          ...identity,
          action,
          codes,
          revision,
          libraryRevision,
        };
      }
      return { operation: input.operation, ...identity, action, codes };
    }
    case 'skillSettings':
      fields(input, ['operation', 'workspaceId', 'request']);
      return { operation: 'skillSettings', workspaceId, request: skillAction(input.request) };
    case 'listPromptSkills':
      fields(input, ['operation', 'workspaceId']);
      return { operation: input.operation, workspaceId };
    case 'previewPromptSkill':
      fields(input, ['operation', 'workspaceId', 'name']);
      if (!validSkill(input.name)) throw new AppError(transportErrors.invalidInput);
      return { operation: input.operation, workspaceId, name: input.name };
    case 'optimizeWriting':
      return { operation: input.operation, ...parseWriting(input) };
    case 'changeEntry':
      fields(input, [
        'operation',
        'workspaceId',
        'directory',
        'path',
        'expectedProjectPath',
        'change',
      ]);
      return {
        operation: input.operation,
        workspaceId,
        directory: string(input.directory),
        path: string(input.path),
        expectedProjectPath: string(input.expectedProjectPath),
        change: entryChange(input.change),
      };
    case 'listFiles':
      fields(input, ['operation', 'workspaceId', 'directory']);
      return { operation: 'listFiles', workspaceId, directory: string(input.directory) };
    case 'readFile':
      fields(input, ['operation', 'workspaceId', 'directory', 'path', 'expectedProjectPath']);
      return {
        operation: 'readFile',
        workspaceId,
        directory: string(input.directory),
        path: string(input.path),
        expectedProjectPath: string(input.expectedProjectPath),
      };
    case 'writeFile': {
      fields(input, [
        'operation',
        'workspaceId',
        'directory',
        'path',
        'text',
        'expectedText',
        'expectedBranch',
        'expectedProjectPath',
      ]);
      const text = fileText(input.text);
      const expectedText = input.expectedText === null ? null : fileText(input.expectedText);
      return {
        operation: 'writeFile',
        workspaceId,
        directory: string(input.directory),
        path: string(input.path),
        text,
        expectedText,
        ...(input.expectedBranch !== undefined
          ? { expectedBranch: string(input.expectedBranch) }
          : {}),
        expectedProjectPath: string(input.expectedProjectPath),
      };
    }
    case 'creationContext':
      fields(input, ['operation', 'workspaceId']);
      return { operation: 'creationContext', workspaceId };
    case 'createDirectory':
      fields(input, ['operation', 'workspaceId', 'input']);
      return { operation: 'createDirectory', workspaceId, input: parseCreationInput(input.input) };
    case 'inspect':
      fields(input, ['operation', 'workspaceId']);
      return { operation: 'inspect', workspaceId };
    case 'setProjectPath':
      fields(input, ['operation', 'workspaceId', 'projectPath']);
      return { operation: 'setProjectPath', workspaceId, projectPath: string(input.projectPath) };
    case 'openDirectory':
      fields(input, ['operation', 'workspaceId', 'directory', 'entry']);
      if (input.entry !== undefined) {
        const entry = record(input.entry);
        fields(entry, ['path', 'expectedProjectPath']);
        const path = string(entry.path);
        if (
          path
            .split('/')
            .some((part) => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))
        )
          throw new AppError(transportErrors.invalidInput);
        return {
          operation: 'openDirectory',
          workspaceId,
          directory: string(input.directory),
          entry: { path, expectedProjectPath: string(entry.expectedProjectPath) },
        };
      }
      return { operation: 'openDirectory', workspaceId, directory: string(input.directory) };
    default:
      throw new AppError(transportErrors.invalidInput);
  }
}

/** Content may be empty; both sides budget decoded UTF-8 before attempting a write. */
function fileText(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    new TextEncoder().encode(value).length > DOCUMENT_TEXT_BYTES
  ) {
    throw new AppError(transportErrors.invalidInput);
  }
  return value;
}

function nullable(value: unknown): string | null {
  return value === null ? null : string(value);
}
function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new AppError(transportErrors.invalidInput);
  }
  return value;
}

/** Validate wire shape and commit IDs; Rust validates dates, path segments and Git state. */
export function parseCreationInput(value: unknown): CreationInput {
  const input = record(value);
  fields(input, [
    'developer',
    'date',
    'title',
    'createBranch',
    'branchKind',
    'expectedBranch',
    'expectedHead',
    'expectedProjectPath',
  ]);
  const expectedHead = nullable(input.expectedHead);
  if (!isBranchKind(input.branchKind)) {
    throw new AppError(transportErrors.invalidInput);
  }
  if (expectedHead !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedHead)) {
    throw new AppError(transportErrors.invalidInput);
  }
  return {
    developer: string(input.developer),
    date: string(input.date),
    title: string(input.title),
    createBranch: boolean(input.createBranch),
    branchKind: input.branchKind,
    expectedBranch: nullable(input.expectedBranch),
    expectedHead,
    expectedProjectPath: string(input.expectedProjectPath),
  };
}

/** Validate a preflight response, including membership of any selected directory in its snapshot. */
export function parseContext(value: unknown): CreationContext {
  const input = record(value);
  fields(input, [
    'kind',
    'snapshot',
    'repository',
    'branch',
    'head',
    'developer',
    'canCreateBranch',
    'identity',
    'existingDirectory',
    'ambiguous',
    'candidates',
  ]);
  if (
    input.kind !== 'context' ||
    typeof input.developer !== 'string' ||
    input.developer.length > MAX_GIT_DEVELOPER_CHARS
  ) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  const snapshot = parseSnapshot(input.snapshot);
  const existingDirectory = nullable(input.existingDirectory);
  const candidates = Array.isArray(input.candidates) ? input.candidates.map(string) : [];
  if (
    input.candidates !== undefined &&
    (!input.ambiguous ||
      existingDirectory ||
      candidates.length < 2 ||
      new Set(candidates).size !== candidates.length ||
      candidates.some((path) => !snapshot.directories.some((dir) => dir.path === path)))
  )
    throw new AppError(transportErrors.invalidResponse, 502);
  if (existingDirectory && !snapshot.directories.some((item) => item.path === existingDirectory)) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  let identity: BranchIdentity | null = null;
  if (input.identity !== null) {
    const item = record(input.identity);
    fields(item, ['developer', 'date', 'title', 'branchKind']);
    if (item.branchKind !== null && !isBranchKind(item.branchKind)) {
      throw new AppError(transportErrors.invalidResponse, 502);
    }
    identity = {
      branchKind: item.branchKind,
      developer: nullable(item.developer),
      date: string(item.date),
      title: string(item.title),
    };
  }
  return {
    kind: 'context',
    snapshot,
    repository: boolean(input.repository),
    branch: nullable(input.branch),
    head: nullable(input.head),
    developer: input.developer,
    canCreateBranch: boolean(input.canCreateBranch),
    identity,
    existingDirectory,
    ambiguous: boolean(input.ambiguous),
    ...(candidates.length ? { candidates } : {}),
  };
}

/** Validate confirmed creation; a newly created branch must have a resulting branch name. */
export function parseCreated(value: unknown): CreatedDirectory {
  const input = record(value);
  fields(input, ['kind', 'directory', 'branch', 'branchCreated']);
  if (input.kind !== 'created') {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  const branch = nullable(input.branch);
  const branchCreated = boolean(input.branchCreated);
  if (branchCreated && branch === null) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  return { kind: 'created', directory: string(input.directory), branch, branchCreated };
}

/** Validate a bounded snapshot with unique relative paths; this does not authorize filesystem access. */
export function parseSnapshot(value: unknown): Snapshot {
  const input = record(value);
  fields(input, ['kind', 'projectPath', 'exists', 'directories']);
  if (
    input.kind !== 'snapshot' ||
    typeof input.exists !== 'boolean' ||
    !Array.isArray(input.directories) ||
    input.directories.length > MAX_DIRECTORY_ENTRIES
  ) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  const paths = new Set<string>();
  const directories = input.directories.map((item) => {
    const entry = record(item);
    fields(entry, ['name', 'path']);
    const path = string(entry.path);
    if (paths.has(path)) {
      throw new AppError(transportErrors.invalidResponse, 502);
    }
    paths.add(path);
    return { name: string(entry.name), path };
  });
  return {
    kind: 'snapshot',
    projectPath: string(input.projectPath),
    exists: input.exists,
    directories,
  };
}

/** Validate registry rows and require any active workspace ID to occur in that catalog. */
export function parseCatalog(value: unknown): Catalog {
  const input = record(value);
  fields(input, ['workspaces', 'currentWorkspaceId', 'defaults', 'recoveryScope']);
  const scope = input.recoveryScope;
  if (scope !== undefined && (typeof scope !== 'string' || !/^[0-9a-f]{64}$/.test(scope)))
    throw new AppError(transportErrors.invalidResponse, 502);
  if (!Array.isArray(input.workspaces) || input.workspaces.length > MAX_WORKSPACES) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  const workspaces = input.workspaces.map((item) => {
    const row = record(item);
    fields(row, ['id', 'title', 'path']);
    return { id: string(row.id), title: string(row.title), path: string(row.path) };
  });
  const currentWorkspaceId =
    input.currentWorkspaceId === null ? null : string(input.currentWorkspaceId);
  if (currentWorkspaceId && !workspaces.some((item) => item.id === currentWorkspaceId)) {
    throw new AppError(transportErrors.invalidResponse, 502);
  }
  return {
    workspaces,
    ...(scope ? { recoveryScope: scope } : {}),
    currentWorkspaceId,
    ...(input.defaults === undefined ? {} : { defaults: parseClientDefaults(input.defaults) }),
  };
}
