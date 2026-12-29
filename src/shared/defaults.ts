/** Packaged defaults and profile overrides share one closed schema. */
import { settingsErrors } from './errors/settings';
import source from '../../dev-doc.defaults.jsonc';
import { MAX_PROBE_MS, MAX_YUNXIAO_MS } from './protocol';
import { documentSorts, writingTypes } from './documentNames';
import { branchKinds } from './branch';
import { AppError } from './errors';

type Rule = 'boolean' | readonly string[] | readonly [number, number];
export const bounds = {
  ui: {
    noticeMs: [500, 60000],
    hoverLeaveMs: [0, 3000],
    previewConcurrency: [1, 8],
    probeTickMs: [50, 1000],
    surfaceWidthPx: [200, 800],
    surfaceHeightPx: [120, 1000],
    helpWidthPx: [200, 800],
    marginPx: [4, 32],
    gapPx: [0, 48],
    selectSearchThreshold: [2, 100],
    selectMinWidthPx: [120, 600],
    selectMaxHeightPx: [160, 800],
  },
  documents: {
    sort: documentSorts,
    treeCollapsed: 'boolean',
    filtersOpen: 'boolean',
    writingType: writingTypes,
    branchKind: branchKinds,
  },
  editor: {
    treeInitialPx: [120, 800],
    treeMinimumPx: [120, 600],
    treeMaximumPx: [160, 800],
    treeStepPx: [1, 100],
    outlineExpandPx: [320, 2000],
    diagramDebounceMs: [0, 3000],
    diagramTimeoutMs: [1000, 60000],
  },
  polling: {
    importMs: [250, 30000],
    importRetryMs: [250, 60000],
    importFailures: [1, 20],
    serviceMs: [250, 10000],
    serviceAttempts: [1, 1200],
    jobMs: [250, 30000],
    jobBackoffMs: [1000, 120000],
    jobJitterMs: [0, 5000],
  },
  agents: {
    concurrency: [1, 16],
    startupMs: [1, 60000],
    executionMs: [1, 3600000],
    probeMs: [1000, MAX_PROBE_MS],
    scheduleMs: [250, 30000],
  },
  yunxiao: {
    operationMs: [1000, MAX_YUNXIAO_MS],
    apiMs: [1000, 60000],
    downloadMs: [1000, 120000],
  },
  openVikingHost: { adminMs: [100, 15000] },
  modelBridge: {
    concurrency: [1, 4],
    routes: [1, 16],
    requestMs: [1000, 300000],
    headersMs: [1000, 30000],
    keepAliveMs: [100, 10000],
  },
  openVikingWorker: {
    imports: [1, 3],
    requests: [1, 16],
    probes: [1, 2],
    connectMs: [100, 15000],
    indexTimeoutMs: [1000, 600000],
    indexPollMs: [100, 10000],
    readyTimeoutMs: [1000, 300000],
    readyPollMs: [100, 5000],
    modelCheckMs: [100, 15000],
    healthMs: [100, 10000],
    readMs: [100, 15000],
    metadataMs: [100, 30000],
    prepareMs: [100, 60000],
    publishMs: [1000, 600000],
  },
} as const satisfies Record<string, Record<string, Rule>>;

type Value<R> = R extends 'boolean' ? boolean : R extends readonly string[] ? R[number] : number;

export type Defaults = {
  [G in keyof typeof bounds]: { [K in keyof (typeof bounds)[G]]: Value<(typeof bounds)[G][K]> };
};
export type ClientDefaults = Pick<Defaults, 'ui' | 'documents' | 'editor' | 'polling'>;

/** Strip only entire comment lines. A slash inside a JSON string remains data. */
export function parseDefaultsText(raw: string): unknown {
  return JSON.parse(
    raw
      .split(/\r\n?|\n/)
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n'),
  );
}

const packaged = object(parseDefaultsText(source), bounds);

function object(value: unknown, keys: object): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !Object.hasOwn(keys, k))
  ) {
    throw new AppError(settingsErrors.invalidDefaults);
  }
  return value as Record<string, unknown>;
}

function validField(rule: Rule, value: unknown) {
  if (rule === 'boolean') return typeof value === 'boolean';
  if (typeof rule[0] === 'string') return rule.some((item) => item === value);
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= rule[0] &&
    typeof rule[1] === 'number' &&
    value <= rule[1]
  );
}

function group<K extends keyof Defaults>(key: K, input: Record<string, unknown>): Defaults[K] {
  const limits = bounds[key];
  const fields = Object.hasOwn(input, key) ? object(input[key], limits) : {};
  const fallback = object(packaged[key], limits);
  const result: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(limits)) {
    const value = Object.hasOwn(fields, name) ? fields[name] : fallback[name];
    if (!validField(rule, value)) throw new AppError(settingsErrors.invalidDefaults);
    result[name] = value;
  }
  // Each schema key was checked above, including fields omitted from the override.
  return Object.freeze(result) as Defaults[K];
}

/** Project only explicitly public groups into authenticated catalog responses. */
export function clientDefaults({ ui, documents, editor, polling }: ClientDefaults): ClientDefaults {
  return { ui, documents, editor, polling };
}

export function parseClientDefaults(value: unknown): ClientDefaults {
  return readClient(object(value, clientDefaults(defaults)));
}

function readClient(input: Record<string, unknown>): ClientDefaults {
  const editor = group('editor', input);
  const polling = group('polling', input);
  if (
    editor.treeMinimumPx > editor.treeInitialPx ||
    editor.treeInitialPx > editor.treeMaximumPx ||
    polling.jobMs > polling.jobBackoffMs
  )
    throw new AppError(settingsErrors.invalidDefaults);
  return { ui: group('ui', input), documents: group('documents', input), editor, polling };
}

/** Replace the entire override. Missing fields always resolve against the packaged template. */
export function parseDefaults(value: unknown): Defaults {
  const input = object(value, bounds);
  const openVikingWorker = group('openVikingWorker', input);
  const modelBridge = group('modelBridge', input);
  if (
    openVikingWorker.readyPollMs > openVikingWorker.readyTimeoutMs ||
    openVikingWorker.indexPollMs > openVikingWorker.indexTimeoutMs ||
    modelBridge.headersMs > modelBridge.requestMs
  )
    throw new AppError(settingsErrors.invalidDefaults);
  return {
    ...readClient(input),
    openVikingHost: group('openVikingHost', input),
    agents: group('agents', input),
    yunxiao: group('yunxiao', input),
    modelBridge,
    openVikingWorker,
  };
}

export const defaults = Object.freeze(parseDefaults({}));
