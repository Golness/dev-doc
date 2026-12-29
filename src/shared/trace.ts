import { invalid, object, textValue } from './agentValues';

export const traceEnvironments = ['dev', 'test', 'pre', 'prod'] as const;
export type TraceEnvironment = (typeof traceEnvironments)[number];
export const diagnosisRecipe = 'diagnosis.v1';

export function validTrace(value: string) {
  return (
    !!value &&
    !/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value) &&
    new TextEncoder().encode(value).length <= 256
  );
}

export function parseTraceRequest(raw: unknown) {
  const v = object(
    raw,
    'operation workspaceId traceId environment developer date branch head project time symptom mode key approved',
  );
  const environment = traceEnvironments.find((env) => env === v.environment);
  const traceId = textValue(v.traceId).trim();
  const developer = textValue(v.developer, 180);
  const date = textValue(v.date, 10);
  const head = textValue(v.head, 64);
  const key = textValue(v.key, 64);
  const mode = v.mode;
  const time = v.time;
  const symptom = v.symptom;
  if (
    !environment ||
    v.operation !== 'startDiagnosis' ||
    v.approved !== true ||
    !validTrace(traceId) ||
    !/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_.-]*$/u.test(developer) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
    !/^[a-z0-9-]{16,64}$/i.test(key) ||
    (mode !== 'report' && mode !== 'repair') ||
    typeof time !== 'string' ||
    (time &&
      (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(time) ||
        !Number.isFinite(Date.parse(time)))) ||
    typeof symptom !== 'string' ||
    symptom.length > 500 ||
    /[\p{Cc}]/u.test(symptom)
  )
    return invalid();
  return {
    operation: 'startDiagnosis' as const,
    workspaceId: textValue(v.workspaceId, 4096),
    traceId,
    environment,
    developer,
    date,
    head,
    branch: textValue(v.branch, 4096),
    project: textValue(v.project, 4096),
    time,
    symptom,
    mode: mode === 'repair' ? ('repair' as const) : ('report' as const),
    key,
    approved: true as const,
  };
}
export type TraceRequest = ReturnType<typeof parseTraceRequest>;

export function parseTraceResult(value: string | null) {
  if (!value) return invalid();
  const v = object(JSON.parse(value), 'directory path');
  const directory = textValue(v.directory);
  const path = v.path === null ? null : textValue(v.path);
  if (
    !/^trace:[a-f0-9]{64}$/.test(directory) ||
    (path && !/^trace-(dev|test|pre|prod)-[a-f0-9]{12}-需求文档\.md$/.test(path))
  )
    return invalid();
  return { directory, path };
}

export function parseTraceCaseCommand(raw: unknown) {
  const v = object(raw, 'operation workspaceId directory expectedProjectPath action');
  const directory = textValue(v.directory);
  if (
    v.operation !== 'traceCase' ||
    !/^trace:[a-f0-9]{64}$/.test(directory) ||
    (v.action !== 'inspect' && v.action !== 'promote')
  )
    return invalid();
  return {
    operation: 'traceCase' as const,
    workspaceId: textValue(v.workspaceId, 4096),
    expectedProjectPath: textValue(v.expectedProjectPath, 4096),
    directory,
    action: v.action === 'promote' ? ('promote' as const) : ('inspect' as const),
  };
}

export function parseTraceCase(raw: unknown, directory: string) {
  const v = object(raw, 'kind directory environment branch head destination path eligible');
  const environment = traceEnvironments.find((e) => e === v.environment);
  const branch = textValue(v.branch, 4096),
    head = textValue(v.head, 64);
  const destination = textValue(v.destination, 4096);
  const path = v.path === null ? null : textValue(v.path);
  const eligible = v.eligible;
  if (
    v.kind !== 'traceCase' ||
    v.directory !== directory ||
    !/^trace:[a-f0-9]{64}$/.test(directory) ||
    !environment ||
    typeof eligible !== 'boolean' ||
    (eligible && path) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) ||
    !destination.startsWith('hotfix/') ||
    !destination.includes('-trace-' + environment + '-') ||
    (path &&
      (!/^trace-(dev|test|pre|prod)-[a-f0-9]{12}-需求文档\.md$/.test(path) ||
        !path.startsWith('trace-' + environment + '-') ||
        !destination.endsWith(path.slice(0, -'-需求文档.md'.length))))
  )
    return invalid();
  return {
    kind: 'traceCase' as const,
    directory,
    environment,
    branch,
    head,
    destination,
    path,
    eligible,
  };
}
export type TraceCase = ReturnType<typeof parseTraceCase>;
