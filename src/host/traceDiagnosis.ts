/** One job in the shared supervisor. Only the Worker may accept and publish its artifact. */
import { traceVerifier, type Verify } from './skills/traceEvidence';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative } from 'node:path';
import type { RegisteredWorkspace } from './contracts';
import { documents } from './execution/resources';
import { scopeOf } from './execution/parents';
import { agentOperation, type ArtifactRecipe, type Supervisor } from './execution/supervisor';
import type { Receipt, RunContext } from './execution/runner';
import type { PromptSkills } from './execution/skills';
import type { WorkerCall } from './solutionReaders';
import { AppError } from '../shared/errors';
import { agentErrors, runErrors } from '../shared/errors/agent';
import { object, textValue } from '../shared/agentValues';
import { parseFile } from '../shared/files';
import { parseContext } from '../shared/workspace';
import {
  diagnosisRecipe,
  parseTraceCase,
  type parseTraceCaseCommand,
  type TraceRequest,
} from '../shared/trace';
import { resolvePromptExecution, resolvePromptSkill } from '../shared/prompts';
import type { HostConfig } from '../shared/settings';

const skill = 'trace-diagnose';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type Bound = {
  scope: string;
  input: TraceRequest;
  expires: number;
  timer: NodeJS.Timeout;
  policy: string;
};
type Bridge = {
  request: WorkerCall;
  agentJobs: (input: unknown, signal: AbortSignal) => Promise<unknown>;
};

function denied(): never {
  throw new AppError(runErrors.policyDenied, 403);
}

function safeText(value: unknown, trace: string, bytes: number) {
  const s = textValue(value, bytes);
  if (
    s.includes('\0') ||
    /(?:authorization|set-cookie|password|api[_-]?key|access[_-]?token)\s*["']?\s*[:=]|bearer\s+\S+/i.test(
      s,
    )
  )
    denied();
  return s.replaceAll(trace, '[trace]');
}

async function handoff(
  raw: string,
  input: TraceRequest,
  workspace: RegisteredWorkspace,
  verify: Verify | undefined,
  request: WorkerCall,
  signal: AbortSignal,
) {
  const v = object(JSON.parse(raw), 'report repair');
  const report = safeText(v.report, input.traceId, 64 * 1024);
  const reportOnly = { report, repair: null };
  if (!verify) return reportOnly;
  // A rejected proposal must not discard an independently valid report.
  try {
    const proposal = v.repair;
    if (!proposal || typeof proposal !== 'object' || !('service' in proposal)) return reportOnly;
    const repair = object(proposal, 'source service deployed expected reproduction evidence');
    if (repair.deployed !== input.head) return reportOnly;
    const evidence = safeText(repair.evidence, input.traceId, 2048);
    const service = textValue(repair.service, 160);
    const source = textValue(repair.source, 512);
    if (source.includes(input.traceId)) denied();
    const expected = safeText(repair.expected, input.traceId, 4096);
    const reproduction = safeText(repair.reproduction, input.traceId, 4096);
    if (
      evidence.trim().length < 8 ||
      expected.trim().length < 8 ||
      !(await verify(input, { source, service, evidence, expected }, signal))
    )
      return reportOnly;
    const file = parseFile(
      await request(
        {
          operation: 'inspectSource',
          id: workspace.id,
          workspace: workspace.path,
          head: input.head,
          source,
        },
        signal,
      ),
    );
    if (!file.text.includes(expected)) return reportOnly;
    return {
      report,
      repair: {
        source,
        expected,
        reproduction,
        deployed: input.head,
        evidence: digest(
          JSON.stringify([
            input.environment,
            service,
            input.head,
            source,
            digest(file.text),
            evidence,
          ]),
        ),
      },
    };
  } catch {
    signal.throwIfAborted();
    return reportOnly;
  }
}

export class Diagnoses implements ArtifactRecipe {
  readonly maxRuns = 1;
  private readonly grants = new Map<string, Bound>();
  constructor(
    private readonly bridge: Bridge,
    private readonly skills: Pick<PromptSkills, 'locate'>,
    private readonly config: Pick<HostConfig, 'prompts' | 'promptExecutions' | 'subagentModel'>,
    private readonly verify?: Verify,
  ) {}

  close() {
    for (const grant of this.grants.values()) clearTimeout(grant.timer);
    this.grants.clear();
  }
  private forget(key: string) {
    clearTimeout(this.grants.get(key)?.timer);
    this.grants.delete(key);
  }

  private policy() {
    const setting = this.config.prompts?.traceDiagnosis;
    if (resolvePromptSkill('traceDiagnosis', setting) !== skill) denied();
    return digest(
      JSON.stringify([
        'native-skill-v2',
        setting,
        this.config.subagentModel,
        resolvePromptExecution('traceDiagnosis', this.config.promptExecutions),
      ]),
    );
  }

  async case(
    w: RegisteredWorkspace,
    input: ReturnType<typeof parseTraceCaseCommand>,
    signal: AbortSignal,
  ) {
    if (w.id !== input.workspaceId) denied();
    const { directory, expectedProjectPath: project } = input;
    const result = await this.bridge.agentJobs(
      {
        scope: scopeOf(w),
        command: {
          op: 'traceCase',
          id: w.id,
          workspace: w.path,
          project,
          directory,
          promote: input.action === 'promote',
        },
      },
      signal,
    );
    const data = parseTraceCase(result, directory);
    if (input.action === 'promote' && !data.path) denied();
    return data;
  }
  async start(
    w: RegisteredWorkspace,
    input: TraceRequest,
    signal: AbortSignal,
    supervisor: Supervisor,
  ) {
    const scope = scopeOf(w);
    if (w.id !== input.workspaceId) denied();
    const before = parseContext(
      await this.bridge.request(
        { operation: 'creationContext', id: w.id, workspace: w.path },
        signal,
      ),
    );
    if (
      !before.canCreateBranch ||
      before.snapshot.projectPath !== input.project ||
      before.branch !== input.branch ||
      before.head !== input.head
    )
      throw new AppError(runErrors.traceSave, 409);

    const policy = this.policy();
    const ref = digest(JSON.stringify([scope, input, policy]));
    for (const [key, g] of this.grants) if (g.expires <= Date.now()) this.forget(key);
    if (this.grants.size >= 64 && !this.grants.has(ref)) throw new AppError(runErrors.busy, 429);
    if (!this.grants.has(ref)) {
      const ttl = 15 * 60 * 1000;
      const timer = setTimeout(() => this.forget(ref), ttl);
      timer.unref();
      this.grants.set(ref, { scope, input, policy, timer, expires: Date.now() + ttl });
    }
    const job = await agentOperation(
      this.bridge,
      supervisor,
      w,
      {
        operation: 'startAgentJob',
        workspaceId: w.id,
        recipe: diagnosisRecipe,
        key: 'trace:' + input.key,
        inputRef: ref,
      },
      signal,
    );
    if ('terminal' in job && job.terminal) this.forget(ref);
    return job;
  }

  plan(w: RegisteredWorkspace, ref: string) {
    const grant = this.grants.get(ref);
    if (!grant || grant.scope !== scopeOf(w) || grant.expires <= Date.now()) denied();
    return { inputs: [ref], reduce: false };
  }

  async execute(
    w: RegisteredWorkspace,
    ref: string,
    context: RunContext,
    supervisor: Supervisor,
  ): Promise<Receipt> {
    this.plan(w, ref);
    const g = this.grants.get(ref);
    if (!g || g.policy !== this.policy()) denied();
    let retry = false;
    try {
      const { input } = g;
      const { signal } = context;
      const deadlineMs = Math.min(g.expires, context.deadlineMs);
      const location = await this.skills.locate(w.path, skill, signal);
      if (!location?.path || !isAbsolute(location.path))
        throw new AppError(agentErrors.skillUnavailable, 409);
      const entry = await realpath(location.path);
      const base = location.resourceBase;
      if (
        basename(entry) !== 'SKILL.md' ||
        (base && (base.kind !== 'directory' || (await realpath(base.path)) !== dirname(entry)))
      )
        denied();
      const rel = relative(await realpath(w.path), entry);
      if (!isAbsolute(rel) && !/^\.\.([\\/]|$)/.test(rel)) denied();
      let verify = this.verify;
      const setup = location.setup;
      const selected = setup
        ? {
            ...location,
            setup: async (env: string, active: AbortSignal) => {
              const data = await setup(env, active);
              verify = traceVerifier(data.values);
              return data;
            },
          }
        : location;
      const files = documents(
        new Map([
          [
            'investigation.json',
            JSON.stringify({
              environment: input.environment,
              traceId: input.traceId,
              mode: input.mode,
              head: input.head,
              time: input.time || null,
              symptom: input.symptom ? safeText(input.symptom, input.traceId, 2048) : '',
            }),
          ],
        ]),
      );
      const ready = () =>
        files.complete() &&
        this.grants.get(ref) === g &&
        g.expires > Date.now() &&
        this.policy() === g.policy;
      const executor = supervisor.promptExecutor(
        { locate: async () => selected },
        {
          traceDiagnosis: {
            skills: [skill],
            providers: undefined,
            readers: ['devdoc_read'],
            tools: [],
            nativeSkill: true,
          },
        },
        this.config,
      );
      const result = await executor.run(
        'traceDiagnosis',
        {},
        {
          workspace: w,
          skillEnvironment: input.environment.toUpperCase(),
          label: 'Trace diagnosis',
          access: {
            nativeTools: true,
            skills: true,
            reads: true,
            shell: true,
            edits: false,
            multiAgent: false,
            webSearch: false,
            images: false,
            mcp: false,
          },
          nativeScope: {
            names: ['skill', 'read', 'glob', 'grep', 'pwsh', 'bash'],
            skills: [skill, 'alibabacloud-dms-skill'],
            ready,
            observe: () => {},
          },
          requireSkill: true,
          documents: files,
          requireDocumentRead: true,
          signal,
          deadlineMs,
          executionMs: deadlineMs - Date.now(),
          selection:
            resolvePromptExecution('traceDiagnosis', this.config.promptExecutions).mode ===
            'subagent'
              ? this.config.subagentModel
              : undefined,
        },
      );
      signal.throwIfAborted();
      if (!ready()) denied();
      const output = await handoff(result.content, input, w, verify, this.bridge.request, signal);
      signal.throwIfAborted();
      if (!ready()) denied();
      const { environment, developer, date, branch, head, project } = input;
      const candidate = JSON.stringify({
        id: w.id,
        workspace: w.path,
        input: {
          key: ref,
          environment,
          developer,
          date,
          branch,
          head,
          project,
          defer: input.mode === 'report',
          ...output,
        },
      });
      if (Buffer.byteLength(candidate) > 256 * 1024) denied();
      return { cleanup: 'confirmed', outcome: { kind: 'completed', candidate } };
    } catch (error) {
      retry = error instanceof AppError && error.code === runErrors.busy;
      throw error;
    } finally {
      if (!retry) this.forget(ref);
    }
  }
}
