import { AppError } from '../../shared/errors';
import { agentErrors, runErrors } from '../../shared/errors/agent';
import { JSON_RESPONSE_BYTES } from '../../shared/protocol';

const MAX_PENDING_TOOLS = 16;

/** A Host-defined operation. The schema describes input to the model, parse validates it at use. */
export interface TaskTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly execute: (raw: unknown, signal: AbortSignal) => Promise<string>;
}

export function defineTool<T>(
  definition: Omit<TaskTool, 'execute'>,
  parse: (input: unknown) => T,
  execute: (input: T, signal: AbortSignal) => Promise<string>,
): TaskTool {
  return { ...definition, execute: (raw, signal) => execute(parse(raw), signal) };
}

export function bindTool(
  tool: TaskTool,
  authorized: (agent: object) => boolean,
  lifetime: AbortSignal,
) {
  const { name, description, parameters } = tool;
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render(_args: unknown, value: string) {
        return [{ type: 'text', text: value }];
      },
    },
    async execute(raw: unknown, exec: { agent: object; signal: AbortSignal }) {
      const signal = AbortSignal.any([lifetime, exec.signal]);
      signal.throwIfAborted();
      if (!authorized(exec.agent)) throw new AppError(agentErrors.scope, 403);
      if (Buffer.byteLength(JSON.stringify({ name, arguments: raw })) > JSON_RESPONSE_BYTES)
        throw new AppError(runErrors.invalidCall);
      const result = await tool.execute(raw, signal);
      signal.throwIfAborted();
      if (!authorized(exec.agent)) throw new AppError(agentErrors.scope, 403);
      if (
        typeof result !== 'string' ||
        Buffer.byteLength(JSON.stringify({ name, result })) > JSON_RESPONSE_BYTES
      )
        throw new AppError(runErrors.outputLimit);
      return result;
    },
  };
}

/** Both adapters bind the same tools to one caller and drain outstanding calls before release. */
export class TaskTools {
  private readonly pending = new Set<Promise<string>>();
  private readonly entries = new Map<string, ReturnType<typeof bindTool>>();
  private readonly abort = new AbortController();

  constructor(
    tasks: readonly TaskTool[],
    private readonly caller: object,
    authorized: () => boolean,
    lifetime: AbortSignal,
  ) {
    const signal = AbortSignal.any([lifetime, this.abort.signal]);
    for (const entry of tasks) {
      if (!entry.name || this.entries.has(entry.name))
        throw new AppError(runErrors.policyDenied, 403);
      const tool = bindTool(entry, (who) => who === caller && authorized(), signal);
      this.entries.set(tool.name, {
        ...tool,
        execute: async (raw, exec) => {
          signal.throwIfAborted();
          if (this.pending.size >= MAX_PENDING_TOOLS) throw new AppError(runErrors.busy, 429);
          // Track before invoking any tool, including synchronous re-entry.
          const work = Promise.resolve().then(() => tool.execute(raw, exec));
          this.pending.add(work);
          try {
            return await work;
          } finally {
            this.pending.delete(work);
          }
        },
      });
    }
  }

  list() {
    return [...this.entries.values()];
  }

  async invoke(name: string, raw: unknown, signal: AbortSignal) {
    const tool = this.entries.get(name);
    if (!tool) throw new AppError(agentErrors.scope, 403);
    return tool.execute(raw, { agent: this.caller, signal });
  }

  async close() {
    this.abort.abort();
    await Promise.allSettled(this.pending);
    this.entries.clear();
  }
}
