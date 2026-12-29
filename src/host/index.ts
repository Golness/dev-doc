import { resolveWorkspace } from './workspaceRegistry';
import { Solutions } from './solution';
import { REPAIR_RECIPE, REVIEW_RECIPE } from '../shared/codeReview';
import { CODING_RECIPE } from '../shared/coding';
import { TASK_RECIPE } from '../shared/taskPlan';
import { SOLUTION_RECIPE } from '../shared/solution';
import { applicableRules } from './applicableRules';
import { needsRuleReview } from '../shared/applicableRules';
import { publicFailure } from '../shared/errors/response';
import { agentErrors } from '../shared/errors/agent';
import { modelBridgeErrors } from '../shared/errors/modelBridge';
import { ovErrors } from '../shared/errors/ov';
import { settingsErrors } from '../shared/errors/settings';
import { transportErrors } from '../shared/errors/transport';
import { workspaceErrors } from '../shared/errors/workspace';
import { ProfileDefaults } from './defaults';
import { clientDefaults } from '../shared/defaults';
import { parseSummary } from '../shared/overview';
import { scopeOf } from './execution/parents';
import { Diagnoses } from './traceDiagnosis';
import { diagnosisRecipe } from '../shared/trace';
import { probe } from './execution/probe';
import { AgentModels } from './execution/models';
import { registerShell } from './skills/task';
import { SkillStore } from './skills/store';
import { SkillManager } from './skills/manager';
import { PromptSkills } from './execution/skills';
import { optimizeWriting } from './writing';
import { streamProposal } from './execution/stream';
import type { PromptContext } from './execution/prompt';
import { sameAgentModel } from '../shared/agentModels';
import { AgentRunner } from './execution/runner';
import { Supervisor, agentOperation, type Recipe } from './execution/supervisor';
import {
  HOST_API_PATH,
  HOST_REQUEST_TIMEOUT_MS,
  JSON_RESPONSE_BYTES,
  MAX_WORKSPACES,
} from '../shared/protocol';
import { IMAGE_WIRE_LIMIT, parseImage, parseImageStored } from '../shared/images';
import {
  modelCheckIds,
  parseRuntime,
  parseDoctor,
  parseGeneralModels,
  defaultManagement,
} from '../shared/openvikingManagement';
import { GeneralModelBridge } from './openvikingGeneralModel';
import {
  saveConfiguration,
  readExistingConfig,
  missingGroups,
  migrateBindings,
} from './openvikingExistingConfig';
import { createHash, randomBytes } from 'node:crypto';
import {
  defaultOpenViking,
  type OpenVikingSecret,
  mergeOpenViking,
  parseOpenVikingCheck,
  parseStandards,
  parseImportStatus,
} from '../shared/openviking';
import { isRequirementOperation } from '../shared/yunxiao';
import { yunxiaoSettings, fetchRequirement } from './yunxiao';
import { parseFiles, parseFile, verifyEntryChange } from '../shared/files';
/** Owner-authenticated API; Rust owns workspace paths, Host owns deployment configuration. */
import { fileURLToPath } from 'node:url';
import { join, isAbsolute, relative } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { openDirectory } from './open-directory';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AppError,
  parseCommand,
  parseSnapshot,
  parseContext,
  parseCreated,
  record,
  string,
} from '../shared/workspace';
import type { HostContext } from './contracts';
import { startWorker } from './worker';
import { parseConfig } from './config';
import { approvedBackend } from '../shared/delegation';
import { promptIds } from '../shared/prompts';
import { parseSettings, sameSettings } from '../shared/settings';
export { Config } from './config';
export { createScopedDelegationProvider } from './delegation/bridge';
export { createDelegationBackend } from './delegation/backends/provider';

const MAX_PENDING_REQUESTS = 96;
const REVISION_BYTES = 16;
const GENERAL_MODEL_CHECKS = new Set<string>([modelCheckIds.text, modelCheckIds.vision]);
const newConnectionRevision = () => randomBytes(REVISION_BYTES).toString('hex');

export const name = 'dev-doc';
export const inject = [
  'credentials',
  'workspaceRegistry',
  'webServer',
  'subprocess',
  'profileContext',
  'configEditor',
];

/** The configuration service owns its queue and reconciliation. Stop waiting on unload
 * so a queued edit cannot deadlock the Loader that is currently disposing this plugin.
 * The edit callback rechecks the signal before committing; service failures stay observed.
 */
function waitForConfiguration(edit: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener('abort', aborted);
      reject(new AppError(transportErrors.requestAborted, 499));
    };
    signal.addEventListener('abort', aborted, { once: true });
    edit.then(
      () => {
        signal.removeEventListener('abort', aborted);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', aborted);
        reject(error);
      },
    );
    if (signal.aborted) aborted();
  });
}

async function body(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  const abort = () => req.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for await (const chunk of req) {
      signal.throwIfAborted();
      if (!Buffer.isBuffer(chunk)) {
        throw new AppError(transportErrors.invalidInput);
      }
      size += chunk.byteLength;
      if (size > IMAGE_WIRE_LIMIT) {
        throw new AppError(transportErrors.inputTooLarge, 413);
      }
      chunks.push(chunk);
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw new AppError(transportErrors.invalidInput);
    }
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function json(
  res: ServerResponse,
  status: number,
  value: unknown,
  limit = JSON_RESPONSE_BYTES,
): void {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > limit) {
    throw new AppError(transportErrors.responseTooLarge, 413);
  }
  if (res.destroyed || res.writableEnded) {
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

/** Activate after private startup succeeds; disposal closes admission and awaits in-flight work. */
export async function apply(ctx: HostContext, input?: unknown): Promise<() => Promise<void>> {
  const config = parseConfig(input);
  let openVikingRevision = newConnectionRevision();
  let existingConfig: Awaited<ReturnType<typeof readExistingConfig>>;
  let existingRead: Promise<void> | undefined;
  const effectiveOpenViking = () => existingConfig?.settings ?? config.openViking;
  const publicOpenViking = (effective = effectiveOpenViking()) => {
    const activeConfig: import('../shared/openviking').OpenVikingSecret = effective ?? {
      ...defaultOpenViking,
      management: undefined,
      apiKey: '',
    };
    const { apiKey, management, ...settings } = activeConfig;
    const { embeddingApiKey = '', vlmApiKey = '', ...managementConfig } = management ?? {};
    const publicSettings = { ...settings, ...(management ? { management: managementConfig } : {}) };
    return {
      configured: !!effective,
      hasApiKey: !!apiKey,
      revision: openVikingRevision,
      settings: publicSettings,
      ...(management ? { hasEmbeddingApiKey: !!embeddingApiKey, hasVlmApiKey: !!vlmApiKey } : {}),
    };
  };
  const workerConnection = () => {
    const { management: _management, ...connection } = effectiveOpenViking() ?? {
      ...defaultOpenViking,
      apiKey: '',
    };
    return { ...connection, rootUri: defaultOpenViking.rootUri };
  };
  const profile = ctx.get('profileContext');
  if (!profile || !isAbsolute(profile.dir)) {
    throw new AppError(settingsErrors.profileUnavailable, 503);
  }
  const profileDefaults = new ProfileDefaults(profile.dir);
  const initial = await profileDefaults.load();
  // Retain the instance during configuration edits: restarting would wait for
  // the HTTP request that is itself awaiting configEditor.edit().
  const removeUpdate = ctx.on?.('internal/update', (next) => {
    const updated = parseConfig(next);
    if (JSON.stringify(config.openViking) !== JSON.stringify(updated.openViking))
      openVikingRevision = newConnectionRevision();
    delete config.openViking;
    delete config.defaultUsername;
    delete config.subagentModel;
    delete config.delegationProvider;
    delete config.delegationBackends;
    delete config.standardsConfigFile;
    delete config.prompts;
    delete config.promptExecutions;
    Object.assign(config, updated);
  });
  let generalModels = new GeneralModelBridge(ctx, initial.modelBridge);
  const effectiveManagement = async (
    management: import('../shared/openvikingManagement').ManagementSecret,
  ): Promise<import('../shared/openvikingManagement').ManagementSecret> => {
    if (management.vlm.source !== 'general') return management;
    if (!management.vlm.model || !management.vlm.providerId)
      throw new AppError(modelBridgeErrors.required, 409);
    const resolved = await generalModels.connection(
      management.vlm.providerId,
      management.vlm.model || undefined,
    );
    return {
      ...management,
      vlm: {
        ...management.vlm,
        source: 'custom',
        model: resolved.model,
        apiBase: resolved.apiBase,
      },
      vlmApiKey: resolved.apiKey,
    };
  };
  const lifetime = new AbortController();
  const refreshExistingConfig = (inspectConnection = false): Promise<void> => {
    // One owned read serves concurrent panels. External changes invalidate existing drafts.
    return (existingRead ??= (async () => {
      const project = config.openViking;
      const { adminMs } = profileDefaults.snapshot.openVikingHost;
      let next = await readExistingConfig(
        profile.dir,
        lifetime.signal,
        project,
        false,
        inspectConnection,
        adminMs,
      );
      if (next?.local?.owned && worker) {
        const external = await readExistingConfig(
          profile.dir,
          lifetime.signal,
          config.openViking,
          true,
          false,
          adminMs,
        );
        if (external?.local && !external.local.owned) {
          const runtime = parseRuntime(
            await worker.openViking(
              { operation: 'managementStatus', pythonPath: '' },
              lifetime.signal,
            ),
          );
          if (!runtime.running && !runtime.starting) {
            const { management: _management, ...connection } = external.settings;
            const service = parseOpenVikingCheck(
              await worker.openViking({ operation: 'check', connection }, lifetime.signal),
            );
            // A configuration file is not evidence that this Worker owns the listening service.
            if (service.health) next = external;
          }
        }
      }
      lifetime.signal.throwIfAborted();
      if (JSON.stringify(project) !== JSON.stringify(config.openViking))
        throw new AppError(settingsErrors.settingsConflict, 409);
      if (JSON.stringify(next) !== JSON.stringify(existingConfig)) {
        existingConfig = next;
        openVikingRevision = newConnectionRevision();
      }
    })().finally(() => {
      existingRead = undefined;
    }));
  };
  const persistProject = async (
    stored: OpenVikingSecret,
    revision: string,
    signal: AbortSignal,
  ) => {
    if (!ctx.configEditor || !ctx.fiber?.entry || !removeUpdate)
      throw new AppError(settingsErrors.settingsUnavailable, 503);
    await waitForConfiguration(
      ctx.configEditor.edit(ctx.fiber.entry, (current) => {
        signal.throwIfAborted();
        const previous = parseConfig(current);
        if (
          revision !== openVikingRevision ||
          JSON.stringify(previous.openViking) !== JSON.stringify(config.openViking)
        )
          throw new AppError(settingsErrors.settingsConflict, 409);
        return { ...previous, openViking: stored };
      }),
      signal,
    );
  };
  const emptyModels = (project: OpenVikingSecret): OpenVikingSecret => {
    const m = project.management;
    if (!m) return project;
    return mergeOpenViking({
      ...project,
      management: {
        ...defaultManagement,
        mode: m.mode,
        port: m.port,
        pythonPath: m.pythonPath,
      },
    });
  };
  const reconcileModels = async (signal: AbortSignal, allowBackfill: boolean) => {
    const project = config.openViking;
    const m = project?.management;
    if (!project || !m) return;
    const cleared = emptyModels(project);
    if (JSON.stringify(project) === JSON.stringify(cleared)) return;
    const revision = openVikingRevision;
    const source = existingConfig;
    const missing = missingGroups(m, source);
    // Discovery can find a different process on the managed port. Its file must
    // never receive the managed deployment's credentials or model defaults.
    const sameDeployment = !source || source.settings.management?.mode === m.mode;
    const retainMissing = async () => {
      // A failure in one group must not keep a stale copy of the other group.
      if (!source || !cleared.management) return;
      const remaining = { ...cleared.management };
      if (missing.embedding) {
        remaining.embedding = m.embedding;
        remaining.embeddingApiKey = m.embeddingApiKey;
      }
      if (missing.vlm) {
        remaining.vlm = m.vlm;
        remaining.vlmApiKey = m.vlmApiKey;
      }
      if (JSON.stringify(remaining) !== JSON.stringify(m))
        await persistProject({ ...project, management: remaining }, revision, signal);
    };
    if (!sameDeployment) {
      await retainMissing();
      return;
    }
    if (!allowBackfill && (missing.embedding || missing.vlm)) {
      await retainMissing();
      throw new AppError(ovErrors.configurationPartial, 409);
    }
    if (missing.embedding || missing.vlm) {
      const actual = source?.settings.management;
      const merged = { ...m };
      if (actual && !missing.embedding) {
        merged.embedding = actual.embedding;
        merged.embeddingApiKey = actual.embeddingApiKey;
      }
      if (actual && !missing.vlm) {
        merged.vlm = actual.vlm;
        merged.vlmApiKey = actual.vlmApiKey;
      }
      try {
        await saveConfiguration(
          profile.dir,
          signal,
          { ...project, management: merged },
          source,
          missing,
          profileDefaults.snapshot.openVikingHost.adminMs,
        );
      } catch (cause) {
        if (
          source &&
          !source.local?.owned &&
          cause instanceof AppError &&
          [
            ovErrors.configAccessDenied,
            ovErrors.configWriteFailed,
            ovErrors.generalModelUnavailable,
          ].some((code) => code === cause.code)
        )
          await retainMissing();
        throw cause;
      }
      await refreshExistingConfig();
      if (!existingConfig || JSON.stringify(project) !== JSON.stringify(config.openViking))
        throw new AppError(settingsErrors.settingsConflict, 409);
      const remaining = missingGroups(m, existingConfig);
      if (remaining.embedding || remaining.vlm) throw new AppError(ovErrors.configWriteFailed, 502);
    } else if (source) {
      await migrateBindings(profile.dir, signal, source);
      if (revision !== openVikingRevision) throw new AppError(settingsErrors.settingsConflict, 409);
    }
    try {
      await persistProject(cleared, openVikingRevision, signal);
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      throw new AppError(ovErrors.configurationPartial, 409);
    }
    if (source?.local?.owned && !source.bindings) await refreshExistingConfig();
  };
  let partialTarget: OpenVikingSecret | undefined;
  const pending = new Set<Promise<void>>();
  let pulling = false;
  const agentModels = new AgentModels(config);
  const promptSkills = new PromptSkills();
  const recipes = new Map<string, Recipe>();
  let supervisor: Supervisor | undefined;
  const supervisors = new Set<Supervisor>();
  const byService = new Map<object, Supervisor>();
  let testingAgent = false;
  let managementMutation = false;
  let unregister: (() => void) | undefined;
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  let starting: ReturnType<typeof startWorker> | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      lifetime.abort();
      unregister?.();
      removeUpdate?.();
      const drains = [...supervisors].map((service) => service.close());
      const closed = Promise.allSettled(drains);
      await Promise.allSettled([...pending]);
      if (starting) {
        await starting.catch(() => undefined);
      }
      try {
        const results = await closed;
        await worker?.close();
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      } finally {
        // Proxy requests still need draining when Worker shutdown reports a failure.
        await generalModels.close();
      }
    })());
  ctx.effect(() => close, 'dev-doc: lifetime');
  try {
    starting = startWorker(
      ctx.subprocess,
      fileURLToPath(new URL('../', import.meta.url)),
      join(profile.dir, 'dev-doc/state.sqlite3'),
      config,
      initial.openVikingWorker,
    );
    // Transfer ownership before resolving startup, including disposal during the handshake.
    starting = starting.then((value) => {
      worker = value;
      return value;
    });
    worker = await starting;
    lifetime.signal.throwIfAborted();
    const native = worker;
    const skillManager = new SkillManager(
      new SkillStore((body, signal) => native.request(body, signal), ctx.credentials),
      (cwd, signal) => promptSkills.candidates(cwd, signal),
      async (signal) => {
        if (!existingConfig && !config.openViking) await refreshExistingConfig(false);
        signal.throwIfAborted();
        return effectiveOpenViking();
      },
      new Set(Object.values(config.prompts ?? {}).flatMap((p) => (p?.skill ? [p.skill] : []))),
      () => config.standardsConfigFile,
    );
    promptSkills.manage(skillManager, (cwd) => {
      const matches = ctx.workspaceRegistry
        .list()
        .filter(
          (item) =>
            ctx.workspaceRegistry.environments.mainDirectory(item.defaultEnvironmentId) === cwd,
        );
      if (matches.length !== 1) throw new AppError(workspaceErrors.workspaceNotFound, 404);
      return resolveWorkspace(ctx.workspaceRegistry, matches[0]);
    });
    const solutions = new Solutions({
      // Keep the existing workflow on its live legacy settings until explicit migration.
      get config() {
        const { prompts, delegationProvider, subagentModel } = config;
        return {
          prompts,
          delegationProvider,
          subagentModel,
          promptExecutions: config.promptExecutions,
        };
      },
      skills: promptSkills,
      request: (body, signal) => native.request(body, signal),
      jobs: (body, signal) => native.agentJobs(body, signal),
      query: async (command, signal) => {
        if (!existingConfig && !config.openViking) await refreshExistingConfig(false);
        if (!effectiveOpenViking()) throw new AppError(ovErrors.notConfigured, 409);
        const revision = openVikingRevision;
        const response = await native.openViking(
          { ...command, connection: workerConnection() },
          signal ?? lifetime.signal,
        );
        if (revision !== openVikingRevision) throw new AppError(ovErrors.targetChanged, 409);
        return response;
      },
    });
    const diagnoses = new Diagnoses(
      {
        request: (body, signal) => native.request(body, signal),
        agentJobs: (body, signal) => native.agentJobs(body, signal),
      },
      promptSkills,
      config,
    );
    recipes.set(diagnosisRecipe, diagnoses);
    lifetime.signal.addEventListener('abort', () => diagnoses.close(), { once: true });
    recipes.set(SOLUTION_RECIPE, solutions);
    recipes.set(TASK_RECIPE, solutions);
    recipes.set(CODING_RECIPE, solutions.coding);
    recipes.set(REVIEW_RECIPE, solutions.coding.review);
    recipes.set(REPAIR_RECIPE, solutions.coding.review);
    // Optional services must never block workspace operations on hosts without local agents.
    ctx.inject?.(['modelController'], (scope) => agentModels.attach(scope));
    ctx.inject?.(['shellEnv'], registerShell);
    ctx.inject?.(['skills'], (scope) => promptSkills.attach(scope));
    const agentServices = [
      'subagents',
      'agents',
      'tools',
      'workspaceRegistry',
      'sessionPersistence',
      'sessionTitle',
    ];
    ctx.inject?.(agentServices, (scope) => {
      if (lifetime.signal.aborted) return;
      if (byService.has(scope.subagents)) throw new AppError(agentErrors.draining, 503);
      const owned = new Supervisor(
        scope,
        native,
        new AgentRunner(profileDefaults),
        recipes,
        agentModels,
        config,
      );
      scope.inject?.(['loader', 'subprocess'], (runtime) =>
        owned.delegations.attachOfficial(runtime),
      );
      scope.on('workspace/session-stop', ({ sessionIds }) => owned.stopSessions(sessionIds));
      byService.set(scope.subagents, owned);
      supervisors.add(owned);
      supervisor = owned;
      scope.effect(
        () => async () => {
          if (supervisor === owned) supervisor = undefined;
          try {
            await owned.close();
          } finally {
            byService.delete(scope.subagents);
            supervisors.delete(owned);
          }
        },
        'dev-doc: subagents',
      );
    });
    unregister = ctx.webServer.register({
      kind: 'exact',
      path: HOST_API_PATH,
      auth: 'required',
      async handler(req, res, peer) {
        if (lifetime.signal.aborted) {
          json(res, 503, { error: transportErrors.pluginClosed });
          return;
        }
        if (peer?.principal.kind !== 'owner' || peer.signal.aborted) {
          json(res, 403, { error: transportErrors.forbidden });
          return;
        }
        // Bound body readers while leaving capacity for both independent Worker queues.
        if (pending.size >= MAX_PENDING_REQUESTS) {
          json(res, 429, { error: transportErrors.workerBusy });
          return;
        }
        const abort = new AbortController();
        let signal = AbortSignal.any([
          lifetime.signal,
          peer.signal,
          abort.signal,
          AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS),
        ]);
        const disconnected = () => {
          if (!res.writableEnded) {
            abort.abort();
          }
        };
        res.once('close', disconnected);
        const work = (async () => {
          let ownsManagementMutation = false;
          try {
            if (req.method !== 'POST') {
              throw new AppError(transportErrors.methodNotAllowed, 405);
            }
            if (!req.headers['content-type']?.startsWith('application/json')) {
              throw new AppError(transportErrors.invalidInput);
            }
            const input = parseCommand(await body(req, signal), config.delegationBackends);
            signal.throwIfAborted();
            const usesConnection = [
              'readStandards',
              'readOpenViking',
              'saveOpenViking',
              'startOpenViking',
              'doctorOpenViking',
              'testOpenViking',
              'openVikingStatus',
              'importOpenViking',
              'removeOpenViking',
            ].includes(input.operation);
            const reload =
              usesConnection ||
              isRequirementOperation(input.operation) ||
              [
                'catalog',
                'testYunxiao',
                'testSubagent',
                'testDelegation',
                'applicableRules',
                'solution',
                'delivery',
                'taskPlan',
                'coding',
                'optimizeWriting',
                'startDiagnosis',
                'startAgentJob',
                'retryAgentJob',
              ].includes(input.operation);
            const tuning = reload ? await profileDefaults.load() : profileDefaults.snapshot;
            signal.throwIfAborted();
            if (
              ['saveOpenViking', 'startOpenViking', 'stopOpenViking', 'readOpenViking'].includes(
                input.operation,
              )
            ) {
              if (managementMutation) throw new AppError(ovErrors.busy, 429);
              managementMutation = true;
              ownsManagementMutation = true;
            }
            if (
              input.operation === 'readOpenViking' &&
              input.purpose === 'recovery' &&
              partialTarget
            ) {
              const actual = await readExistingConfig(
                profile.dir,
                signal,
                partialTarget,
                false,
                false,
                tuning.openVikingHost.adminMs,
              );
              if (!actual) throw new AppError(ovErrors.existingConfigUnreadable, 502);
              json(res, 200, publicOpenViking(actual.settings));
              return;
            }
            if (
              usesConnection &&
              (['readOpenViking', 'saveOpenViking', 'startOpenViking', 'doctorOpenViking'].includes(
                input.operation,
              ) ||
                (!existingConfig && !config.openViking))
            ) {
              await refreshExistingConfig(
                (input.operation === 'readOpenViking' && input.purpose !== 'connection') ||
                  !!existingConfig?.revision,
              );
              signal.throwIfAborted();
            }
            if (input.operation === 'openVikingModels') {
              json(res, 200, parseGeneralModels(await generalModels.catalog()));
              return;
            }
            if (
              input.operation === 'runtimeOpenViking' ||
              input.operation === 'startOpenViking' ||
              input.operation === 'stopOpenViking'
            ) {
              const management = effectiveOpenViking()?.management;
              if (input.operation === 'runtimeOpenViking') {
                json(
                  res,
                  200,
                  parseRuntime(
                    await native.openViking(
                      {
                        operation: 'managementStatus',
                        pythonPath: management?.pythonPath ?? defaultManagement.pythonPath,
                      },
                      signal,
                    ),
                  ),
                );
              } else if (input.operation === 'stopOpenViking') {
                const stopped = parseRuntime(
                  await native.openViking({ operation: 'stopManaged' }, signal),
                );
                await generalModels.close();
                generalModels = new GeneralModelBridge(ctx, initial.modelBridge);
                json(res, 200, stopped);
              } else {
                if (!management || management.mode !== 'managed')
                  throw new AppError(ovErrors.managedRequired, 409);
                const effective = await effectiveManagement(management);
                json(
                  res,
                  200,
                  parseRuntime(
                    await native.openViking(
                      { operation: 'startManaged', management: effective },
                      signal,
                    ),
                  ),
                );
              }
              return;
            }
            if (input.operation === 'doctorOpenViking') {
              // Check the configured service. An unsaved form is not its running configuration.
              const connection = effectiveOpenViking() ?? mergeOpenViking(input.settings);
              const { management: draftManagement, ...remote } = connection;
              const service = parseOpenVikingCheck(
                await native.openViking({ operation: 'check', connection: remote }, signal),
              );
              const checks = [
                {
                  id: 'health',
                  ok: service.health,
                  ...(service.error ? { code: service.error } : {}),
                },
                { id: 'ready', ok: service.ready },
                { id: 'initialized', ok: service.initialized },
              ];
              if (draftManagement?.mode === 'managed') {
                let management = draftManagement;
                let generalError: string | undefined;
                try {
                  management = await effectiveManagement(draftManagement);
                } catch (cause) {
                  generalError =
                    cause instanceof AppError ? cause.code : ovErrors.generalModelUnavailable;
                  management = {
                    ...draftManagement,
                    vlm: { ...draftManagement.vlm, source: 'custom', model: '', apiBase: '' },
                    vlmApiKey: '',
                  };
                }
                const models = parseDoctor(
                  await native.openViking({ operation: 'doctorManaged', management }, signal),
                );
                checks.push(
                  ...models.checks.map((check) =>
                    generalError && GENERAL_MODEL_CHECKS.has(check.id)
                      ? { ...check, ok: false, code: generalError }
                      : check,
                  ),
                );
              }
              json(res, 200, { ok: checks.every((check) => check.ok), checks });
              return;
            }
            if (input.operation === 'readOpenViking') {
              if (!input.purpose) {
                partialTarget = undefined;
                await reconcileModels(signal, true);
              }
              json(
                res,
                200,
                publicOpenViking(
                  existingConfig?.settings ?? (config.openViking && emptyModels(config.openViking)),
                ),
              );
              return;
            }
            if (input.operation === 'saveOpenViking') {
              const nextMode =
                input.settings.management?.mode ??
                effectiveOpenViking()?.management?.mode ??
                'remote';
              if (config.openViking?.management?.mode === 'managed' && nextMode !== 'managed') {
                const runtime = parseRuntime(
                  await native.openViking(
                    {
                      operation: 'managementStatus',
                      pythonPath: config.openViking.management.pythonPath,
                    },
                    signal,
                  ),
                );
                if (runtime.running || runtime.starting)
                  throw new AppError(ovErrors.runtimeBusy, 409);
              }
              if (!ctx.configEditor || !ctx.fiber?.entry || !removeUpdate)
                throw new AppError(settingsErrors.settingsUnavailable, 503);
              if (input.expectedRevision !== openVikingRevision)
                throw new AppError(settingsErrors.settingsConflict, 409);
              const next = mergeOpenViking(input.settings, effectiveOpenViking());
              if (
                next.management?.mode === 'managed' &&
                existingConfig?.local &&
                !existingConfig.local.owned &&
                next.baseUrl === existingConfig.settings.baseUrl
              ) {
                const { management: _management, ...connection } = existingConfig.settings;
                const service = parseOpenVikingCheck(
                  await native.openViking({ operation: 'check', connection }, signal),
                );
                if (service.health) throw new AppError(ovErrors.portInUse, 409);
              }
              partialTarget = undefined;
              const stored = await saveConfiguration(
                profile.dir,
                signal,
                next,
                existingConfig,
                undefined,
                tuning.openVikingHost.adminMs,
              );
              try {
                // A secret read from the service must never be copied to the project.
                if (stored.management) {
                  stored.management = {
                    ...stored.management,
                    embeddingApiKey: input.settings.management?.embeddingApiKey || '',
                    vlmApiKey: input.settings.management?.vlmApiKey || '',
                  };
                }
                await persistProject(stored, input.expectedRevision, signal);
                await refreshExistingConfig();
                await reconcileModels(signal, false);
              } catch (cause) {
                // The model file/PATCH has already committed. Do not imply it was rolled back.
                if (!next.management) throw cause;
                if (
                  next.baseUrl !== config.openViking?.baseUrl ||
                  next.management.mode !== config.openViking?.management?.mode
                )
                  partialTarget = emptyModels(next);
                await refreshExistingConfig().catch(() => undefined);
                throw new AppError(ovErrors.configurationPartial, 409);
              }
              json(res, 200, publicOpenViking());
              return;
            }
            if (input.operation === 'readStandards') {
              if (!effectiveOpenViking()) throw new AppError(ovErrors.notConfigured, 409);
              const revision = openVikingRevision;
              const result = await native.openViking(
                { operation: 'standards', connection: workerConnection() },
                signal,
              );
              if (revision !== openVikingRevision) throw new AppError(ovErrors.targetChanged, 409);
              json(res, 200, parseStandards(result));
              return;
            }
            if (input.operation === 'testOpenViking') {
              const { management: _management, ...connection } = mergeOpenViking(
                input.settings,
                effectiveOpenViking(),
              );
              json(
                res,
                200,
                parseOpenVikingCheck(
                  await native.openViking({ operation: 'check', connection }, signal),
                ),
              );
              return;
            }
            if (
              input.operation === 'openVikingStatus' ||
              input.operation === 'importOpenViking' ||
              input.operation === 'removeOpenViking'
            ) {
              if (!effectiveOpenViking()) throw new AppError(ovErrors.notConfigured, 409);
              const entryWorkspace = ctx.workspaceRegistry
                .list()
                .find((item) => item.id === input.workspaceId);
              if (!entryWorkspace) throw new AppError(workspaceErrors.workspaceNotFound, 404);
              const workspace = resolveWorkspace(ctx.workspaceRegistry, entryWorkspace);
              const selection = {
                id: workspace.id,
                workspaceName: workspace.title,
                workspace: workspace.path,
                directory: input.directory,
                path: input.path,
                expectedProjectPath: input.expectedProjectPath,
              };
              // Capture the revision and connection together before any Worker await.
              const revision = openVikingRevision;
              if (input.operation === 'removeOpenViking' && input.expectedRevision !== revision)
                throw new AppError(ovErrors.targetChanged, 409);
              const command = {
                operation:
                  input.operation === 'importOpenViking'
                    ? 'import'
                    : input.operation === 'removeOpenViking'
                      ? 'remove'
                      : 'status',
                connection: workerConnection(),
                selection,
                ...(input.operation === 'importOpenViking'
                  ? { expectedText: input.expectedText }
                  : {}),
                ...(input.operation === 'removeOpenViking'
                  ? { expectedUri: input.expectedUri }
                  : {}),
              };
              const result = parseImportStatus(await native.openViking(command, signal));
              json(
                res,
                200,
                input.operation === 'openVikingStatus' ? { ...result, revision } : result,
              );
              return;
            }
            if (input.operation === 'readAgentModels') {
              json(res, 200, await agentModels.catalog(signal));
              return;
            }
            if (input.operation === 'readDelegationProviders') {
              if (!supervisor) throw new AppError(agentErrors.testUnavailable, 503);
              json(res, 200, supervisor.delegations.providers());
              return;
            }
            if (input.operation === 'readSettings' || input.operation === 'saveSettings') {
              if (!ctx.configEditor || !ctx.fiber?.entry || !removeUpdate) {
                throw new AppError(settingsErrors.settingsUnavailable, 503);
              }
              if (input.operation === 'saveSettings') {
                const selected = input.settings.subagentModel;
                if (selected && !sameAgentModel(selected, input.expected.subagentModel)) {
                  await agentModels.options(signal, selected);
                }
                signal.throwIfAborted();
                await waitForConfiguration(
                  ctx.configEditor.edit(ctx.fiber.entry, (current) => {
                    signal.throwIfAborted();
                    const previous = parseConfig(current);
                    if (!sameSettings(previous, input.expected)) {
                      throw new AppError(settingsErrors.settingsConflict, 409);
                    }
                    // A removed backend must not prevent unrelated edits or clearing the setting.
                    const changed = new Set<import('../shared/delegation').DelegationProvider>();
                    const provider = input.settings.delegationProvider;
                    if (provider && provider !== previous.delegationProvider) changed.add(provider);
                    for (const id of promptIds) {
                      const before = previous.promptExecutions?.[id];
                      const next = input.settings.promptExecutions?.[id];
                      if (
                        next?.mode === 'delegation' &&
                        (before?.mode !== 'delegation' || next.provider !== before.provider)
                      )
                        changed.add(next.provider);
                    }
                    if (changed.size) {
                      const catalog = supervisor?.delegations.providers();
                      for (const name of changed) {
                        if (
                          !approvedBackend(name, previous.delegationBackends) ||
                          !catalog?.some(
                            (item) => item.provider === name && item.status === 'available',
                          )
                        )
                          throw new AppError(agentErrors.delegationUnavailable, 409);
                      }
                    }
                    return {
                      ...input.settings,
                      ...(previous.delegationBackends
                        ? { delegationBackends: previous.delegationBackends }
                        : {}),
                      ...(previous.standardsConfigFile
                        ? { standardsConfigFile: previous.standardsConfigFile }
                        : {}),
                      ...(previous.openViking ? { openViking: previous.openViking } : {}),
                    };
                  }),
                  signal,
                );
              }
              json(
                res,
                200,
                parseSettings({
                  requestTimeoutMs: config.requestTimeoutMs,
                  startupTimeoutMs: config.startupTimeoutMs,
                  defaultUsername: config.defaultUsername,
                  subagentModel: config.subagentModel,
                  delegationProvider: config.delegationProvider,
                  prompts: config.prompts,
                  promptExecutions: config.promptExecutions,
                }),
              );
              return;
            }
            if (input.operation === 'testYunxiao') {
              if (pulling) throw new AppError(transportErrors.workerBusy, 429);
              pulling = true;
              try {
                json(
                  res,
                  200,
                  await yunxiaoSettings(
                    ctx.credentials,
                    input,
                    AbortSignal.any([signal, AbortSignal.timeout(tuning.yunxiao.operationMs)]),
                    tuning.yunxiao,
                  ),
                );
              } finally {
                pulling = false;
              }
              return;
            }
            if (
              input.operation === 'readYunxiao' ||
              input.operation === 'saveYunxiao' ||
              input.operation === 'clearYunxiao'
            ) {
              json(res, 200, await yunxiaoSettings(ctx.credentials, input, signal));
              return;
            }
            const registered = ctx.workspaceRegistry.list();
            if (input.operation === 'catalog') {
              if (registered.length > MAX_WORKSPACES) {
                throw new AppError(workspaceErrors.workspaceBudgetExceeded, 413);
              }
              json(res, 200, {
                defaults: clientDefaults(tuning),
                // Only an authenticated profile owner reaches this point. Keep host paths out of storage names.
                recoveryScope: createHash('sha256')
                  .update('dev-doc:owner:' + profile.dir)
                  .digest('hex'),
                workspaces: registered.map((entry) => {
                  const { id, path, title } = resolveWorkspace(ctx.workspaceRegistry, entry);
                  return { id, path, title: title || id };
                }),
                currentWorkspaceId:
                  registered.find(
                    (item) =>
                      input.sessionId && item.sessionIds.some((id) => id === input.sessionId),
                  )?.id ?? null,
              });
              return;
            }
            const selected = registered.find((item) => item.id === input.workspaceId);
            if (!selected) {
              throw new AppError(workspaceErrors.workspaceNotFound, 404);
            }
            const workspace = resolveWorkspace(ctx.workspaceRegistry, selected);
            // Absolute path authority comes from the registry, never from browser-supplied JSON.
            const identity = { id: workspace.id, workspace: workspace.path };
            let output: unknown;
            switch (input.operation) {
              case 'traceCase':
                output = await diagnoses.case(workspace, input, signal);
                break;
              case 'startDiagnosis':
                if (!supervisor) throw new AppError(agentErrors.unavailable, 503);
                output = await diagnoses.start(workspace, input, signal, supervisor);
                break;
              case 'skillSettings':
                output = await skillManager.action(workspace, input.request, signal);
                break;
              case 'listPromptSkills':
                output = await promptSkills.list(workspace.path, signal);
                break;
              case 'previewPromptSkill':
                output = await promptSkills.preview(workspace.path, input.name, signal);
                break;
              case 'deliveryOverview': {
                const snapshot = parseSnapshot(
                  await native.request({ operation: 'inspect', ...identity }, signal),
                );
                const project = snapshot.projectPath;
                const summary = parseSummary(
                  await native.agentJobs(
                    {
                      scope: scopeOf(workspace),
                      command: { op: 'overview', ...identity, project, after: input.after },
                    },
                    signal,
                  ),
                  input.after,
                );
                const visible = new Set(snapshot.directories.map((item) => item.path));
                output = {
                  project,
                  summary: {
                    ...summary,
                    rows: summary.rows.filter((row) => visible.has(row.directory)),
                  },
                };
                break;
              }
              case 'delivery':
                output = await solutions.delivery.operate(workspace, input, signal, supervisor);
                break;
              case 'coding':
              case 'taskPlan':
              case 'solution':
                output = await solutions.operate(workspace, input, signal, supervisor);
                if (input.operation === 'taskPlan' && input.action === 'approve')
                  await solutions.delivery.advance(workspace, input, signal, supervisor);
                break;
              case 'applicableRules': {
                const executionMs = tuning.agents.startupMs + tuning.agents.executionMs;
                signal = AbortSignal.any([
                  lifetime.signal,
                  peer.signal,
                  abort.signal,
                  AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS * 2 + executionMs),
                ]);
                let revision = openVikingRevision;
                const check = () => {
                  if (revision !== openVikingRevision)
                    throw new AppError(ovErrors.targetChanged, 409);
                };
                const queryStandards = async (
                  command: Record<string, unknown>,
                  toolSignal?: AbortSignal,
                ) => {
                  if (!existingConfig && !config.openViking) {
                    await refreshExistingConfig(false);
                    revision = openVikingRevision;
                  }
                  if (!effectiveOpenViking()) throw new AppError(ovErrors.notConfigured, 409);
                  check();
                  const response = await native.openViking(
                    { ...command, connection: workerConnection() },
                    toolSignal ? AbortSignal.any([signal, toolSignal]) : signal,
                  );
                  check();
                  return response;
                };
                const run = (report?: PromptContext['report']) =>
                  applicableRules(
                    {
                      prompts: config.prompts,
                      skills: promptSkills,
                      workspace,
                      supervisor,
                      request: (body, caller) => native.request(body, caller),
                      signal,
                      executionMs,
                      report,
                      queryStandards,
                      check,
                    },
                    input,
                  ).then(async (page) => {
                    if (['auto', 'parse', 'adopt', 'keep', 'confirm'].includes(input.action))
                      await solutions.delivery.advance(
                        workspace,
                        input,
                        signal,
                        supervisor,
                        needsRuleReview(page) || page.verification !== 'verified'
                          ? null
                          : (page.basis?.revision ?? null),
                      );
                    return page;
                  });
                if (req.headers.accept === 'application/x-ndjson') {
                  await streamProposal(res, signal, run);
                  return;
                }
                output = await run();
                break;
              }
              case 'optimizeWriting': {
                signal = AbortSignal.any([
                  lifetime.signal,
                  peer.signal,
                  abort.signal,
                  AbortSignal.timeout(
                    HOST_REQUEST_TIMEOUT_MS + tuning.agents.startupMs + tuning.agents.executionMs,
                  ),
                ]);
                const run = (report?: PromptContext['report']) =>
                  optimizeWriting(
                    {
                      supervisor,
                      skills: promptSkills,
                      prompts: config.prompts,
                      workspace,
                      signal,
                      executionMs: tuning.agents.startupMs + tuning.agents.executionMs,
                      report,
                    },
                    input,
                  );
                if (req.headers.accept === 'application/x-ndjson') {
                  await streamProposal(res, signal, run);
                  return;
                }
                output = await run();
                break;
              }
              case 'testDelegation':
              case 'testSubagent': {
                if (!supervisor) throw new AppError(agentErrors.testUnavailable, 503);
                if (testingAgent) throw new AppError(agentErrors.testBusy, 429);
                testingAgent = true;
                try {
                  const probeSignal = AbortSignal.any([lifetime.signal, peer.signal, abort.signal]);
                  await probe(
                    res,
                    supervisor,
                    workspace,
                    input,
                    probeSignal,
                    tuning.agents.probeMs,
                  );
                } finally {
                  testingAgent = false;
                }
                return;
              }
              case 'startAgentJob':
              case 'getAgentJob':
              case 'listAgentJobs':
              case 'retryAgentJob':
              case 'cancelAgentJob':
                if (
                  input.operation === 'startAgentJob' &&
                  (input.recipe === diagnosisRecipe ||
                    input.recipe === SOLUTION_RECIPE ||
                    input.recipe === TASK_RECIPE ||
                    input.recipe === CODING_RECIPE ||
                    input.recipe === REVIEW_RECIPE ||
                    input.recipe === REPAIR_RECIPE)
                )
                  throw new AppError(agentErrors.scope, 403);
                output = await agentOperation(native, supervisor, workspace, input, signal);
                break;
              case 'prepareRequirementUpdate':
              case 'updateRequirement':
              case 'lookupRequirement':
              case 'pullRequirement': {
                if (pulling) throw new AppError(transportErrors.workerBusy, 429);
                pulling = true;
                signal = AbortSignal.any([
                  lifetime.signal,
                  peer.signal,
                  abort.signal,
                  AbortSignal.timeout(tuning.yunxiao.operationMs),
                ]);
                try {
                  output = await fetchRequirement(
                    ctx.credentials,
                    input,
                    identity,
                    native,
                    signal,
                    tuning.yunxiao,
                  );
                } finally {
                  pulling = false;
                }
                break;
              }
              case 'putImage':
              case 'readImage': {
                const { workspaceId: _workspaceId, ...command } = input;
                const value = await native.request({ ...command, ...identity }, signal);
                output =
                  input.operation === 'putImage'
                    ? { kind: 'imageStored', ...parseImageStored(value) }
                    : { kind: 'image', ...parseImage(value) };
                break;
              }
              case 'changeEntry': {
                const { operation, directory, path, expectedProjectPath, change } = input;
                output = verifyEntryChange(
                  await native.request(
                    { operation, ...identity, directory, path, expectedProjectPath, change },
                    signal,
                  ),
                  path,
                );
                break;
              }
              case 'listFiles':
                output = parseFiles(
                  await native.request(
                    { operation: 'listFiles', ...identity, directory: input.directory },
                    signal,
                  ),
                );
                break;
              case 'readFile':
                output = parseFile(
                  await native.request(
                    {
                      operation: 'readFile',
                      ...identity,
                      directory: input.directory,
                      path: input.path,
                      expectedProjectPath: input.expectedProjectPath,
                    },
                    signal,
                  ),
                );
                break;
              case 'writeFile':
                output = parseFile(
                  await native.request(
                    {
                      operation: 'writeFile',
                      ...identity,
                      directory: input.directory,
                      path: input.path,
                      text: input.text,
                      expectedText: input.expectedText,
                      ...(input.expectedBranch !== undefined
                        ? { expectedBranch: input.expectedBranch }
                        : {}),
                      expectedProjectPath: input.expectedProjectPath,
                    },
                    signal,
                  ),
                );
                break;
              case 'creationContext': {
                const context = parseContext(
                  await native.request({ operation: 'creationContext', ...identity }, signal),
                );
                // Both New and Locate may open the form. Only the editable suggestion
                // uses the profile default; branch identity and lookup stay Worker-owned.
                output = { ...context, developer: config.defaultUsername ?? context.developer };
                break;
              }
              case 'createDirectory':
                output = parseCreated(
                  await native.request(
                    { operation: 'createDirectory', ...identity, input: input.input },
                    signal,
                  ),
                );
                break;
              case 'inspect':
                output = parseSnapshot(
                  await native.request({ operation: 'inspect', ...identity }, signal),
                );
                break;
              case 'setProjectPath':
                output = parseSnapshot(
                  await native.request(
                    { operation: 'setProjectPath', ...identity, projectPath: input.projectPath },
                    signal,
                  ),
                );
                break;
              case 'openDirectory': {
                const resolved = record(
                  await native.request(
                    { operation: 'resolveDirectory', ...identity, directory: input.directory },
                    signal,
                  ),
                );
                if (resolved.kind !== 'resolved') {
                  throw new AppError(transportErrors.invalidResponse, 502);
                }
                let entry;
                if (input.entry) {
                  const { path, expectedProjectPath } = input.entry;
                  const listing = parseFiles(
                    await native.request(
                      { operation: 'listFiles', ...identity, directory: input.directory },
                      signal,
                    ),
                  );
                  const target = listing.files.find((item) => item.path === path);
                  if (!target) throw new AppError(workspaceErrors.fileChanged, 409);
                  entry = {
                    path,
                    folder: !!target.folder,
                    expectedRoot: join(workspace.path, expectedProjectPath, input.directory),
                  };
                }
                await openDirectory(string(resolved.path), workspace.path, signal, entry);
                output = { opened: true };
                break;
              }
            }
            signal.throwIfAborted();
            json(res, 200, output, input.operation === 'readImage' ? IMAGE_WIRE_LIMIT : undefined);
          } catch (error) {
            const failure = publicFailure(error, signal.aborted);
            json(res, failure.status, { error: failure.code });
          } finally {
            if (ownsManagementMutation) managementMutation = false;
            res.off('close', disconnected);
          }
        })();
        pending.add(work);
        try {
          await work;
        } finally {
          pending.delete(work);
        }
      },
    });
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
