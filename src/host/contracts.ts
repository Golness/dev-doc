/** Narrow structural views of the target DSH public services, verified against Host source. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import type { WorkspaceId, SessionId } from '../shared/dsh-identity';
import type { Branded } from '@deepseek-ai/dsh-brand';

/** Structural subsets of dsh-llm and dsh-attachment public Host contracts. */
export interface HostImageRef {
  attachmentId: Branded<'AttachmentId'>;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: number;
  width: number;
  height: number;
  name?: string;
  originalDimensions?: { width: number; height: number };
}
export type HostPromptPart =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: HostImageRef };
export interface HostAttachments {
  saveImages(
    inputs: readonly {
      data: Uint8Array;
      mediaType: HostImageRef['mediaType'];
      name?: string;
    }[],
  ): Promise<readonly HostImageRef[]>;
}
export interface HostCallConfig {
  provider: string;
  model: string;
  reasoningEffort?: Branded<'ReasoningEffortId'>;
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
}
export type HostRequestMessage =
  | { role: 'user'; content: readonly HostPromptPart[] }
  | {
      id: Branded<'MessageId'>;
      role: 'assistant';
      content: readonly HostPromptPart[];
      source: { kind: 'model'; provider: string; model: string };
    };
export interface HostTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}
export type HostStreamChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta' | 'reasoning-delta'; index: number; text: string }
  | {
      type: 'tool-call-delta';
      index: number;
      id: Branded<'ToolCallId'>;
      name?: string;
      argumentsDelta: string;
    }
  | { type: 'block-end'; index: number; block: { type: string } }
  | { type: 'usage'; usage: HostTokenUsage }
  | { type: 'finish'; reason: { kind: string } };
export interface HostLlm {
  listProviders(): { id: string; name: string }[];
  listModels(provider: string): Promise<
    {
      provider: string;
      id: string;
      name: string;
      inputModalities?: readonly string[];
    }[]
  >;
  prepareCall(
    config: HostCallConfig,
    signal?: AbortSignal,
  ): Promise<{
    readonly config: HostCallConfig;
    readonly inputModalities?: readonly string[];
    stream(
      options: HostCallConfig & {
        messages: HostRequestMessage[];
        system?: string;
        tools?: { name: string; description: string; parameters: Record<string, unknown> }[];
        signal?: AbortSignal;
      },
    ): AsyncIterable<HostStreamChunk>;
  }>;
}
export interface GeneralModelServices {
  llm?: HostLlm;
  attachments?: HostAttachments;
}

export interface ProcessHandle {
  stdin: Writable | undefined;
  stdout: Readable | undefined;
  done: Promise<unknown>;
  terminate(): void;
  waitForExit(signal?: AbortSignal): Promise<boolean>;
}
export interface Subprocess {
  spawn(spec: {
    argv: readonly string[];
    env?: NodeJS.ProcessEnv;
    cwd: string;
    graceMs: number;
    stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: { maxBytes: number } };
  }): ProcessHandle;
}
export interface RegisteredWorkspace {
  id: WorkspaceId;
  title: string;
  path: string;
  sessionIds: readonly SessionId[];
}
export interface HostWorkspace extends Omit<RegisteredWorkspace, 'path'> {
  readonly defaultEnvironmentId: Branded<'EnvironmentId'>;
}
export interface WorkspaceRegistry<T extends HostWorkspace = HostWorkspace> {
  list(): readonly T[];
  environments: { mainDirectory(id: HostWorkspace['defaultEnvironmentId']): string };
}
export interface Peer {
  principal: { readonly kind: string };
  signal: AbortSignal;
}
export interface HostContext extends GeneralModelServices {
  inject?(names: ['shellEnv'], setup: (scope: import('./skills/task').ShellScope) => void): unknown;
  inject?(
    names: ['skills'],
    setup: (scope: import('./execution/skills').SkillScope) => void,
  ): unknown;
  inject?(
    names: ['modelController'],
    setup: (scope: import('./execution/models').ModelScope) => void,
  ): unknown;
  inject?(
    names: string[],
    setup: (scope: import('./execution/activation').AgentScope) => void,
  ): unknown;
  credentials?: {
    readRecord(key: string): Promise<unknown>;
    modifyRecord(
      key: string,
      mutate: (
        current: unknown,
      ) => Promise<{ kind: 'grant'; payload: { org: string; project: string; token: string } }>,
    ): Promise<unknown>;
  };
  /** The entry identity is passed back unchanged to its owning service. */
  fiber?: { entry: object };
  configEditor?: {
    edit(
      entry: object,
      change: (
        current: Record<string, unknown>,
        inherited: Record<string, unknown>,
      ) => Record<string, unknown>,
    ): Promise<void>;
  };
  on?(event: 'internal/update', listener: (config: unknown) => void): () => void;
  effect(setup: () => () => Promise<void>, label?: string): unknown;
  workspaceRegistry: WorkspaceRegistry;
  subprocess: Subprocess;
  get(key: 'profileContext'): { dir: string } | undefined;
  webServer: {
    register(route: {
      kind: 'exact';
      path: string;
      auth: 'required';
      handler(req: IncomingMessage, res: ServerResponse, peer?: Peer): Promise<void>;
    }): () => void;
  };
}
