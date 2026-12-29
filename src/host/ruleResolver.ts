import { AppError } from '../shared/errors';
import { isolatedAccess } from './execution/access';
import { agentErrors, runErrors } from '../shared/errors/agent';
import { transportErrors } from '../shared/errors/transport';
import { ovErrors } from '../shared/errors/ov';
import { isIssueCode, type RuleIssue } from '../shared/ruleDiagnostics';
import type { Selection } from '../shared/applicableRules';
import { ruleIndex } from '../shared/ruleCatalog';
import type { StandardsSnapshot } from '../shared/openviking';
import { runPrompt, PromptFailure, type PromptContext } from './execution/prompt';
import { documents } from './execution/resources';
import { readingList } from '../shared/ruleProject';
import type { Rejection, RuleActivity } from '../shared/ruleBasis';
import { judgmentTool } from './ruleJudgment';
import { discovery, numberDocument, type Hit } from './ruleEvidence';
import { planRules } from './rulePlan';
// Validate the entire Worker response. Only the first ten distinct eligible hits
// of each query contribute to semantic recall. Other sources are never capped.
const hitsPerQuery = 10;

export type QueryStandards = (
  command: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

export async function resolveRules(
  ctx: PromptContext & { queryStandards: QueryStandards },
  input: Selection,
  initial: StandardsSnapshot,
  deadline: number,
  path: string,
  load: (paths: string[], signal: AbortSignal) => Promise<StandardsSnapshot>,
) {
  const plan = planRules(input, initial);
  const paths = new Set(plan.paths);
  const locations = initial.locations ?? {};
  const allowed = new Map(
    [...plan.registered].filter(
      ([, { path }]) =>
        input.entries.some((scope) => path.startsWith(scope + '/')) && locations[path]?.length,
    ),
  );
  const started = performance.now();
  let discoveryMs = 0,
    judgmentMs = 0;
  let activity: RuleActivity = 'discovery';
  const lines = new Map<string, string>();
  const files = new Map<string, string>();
  files.set(path, 'REQ\n' + numberDocument(input.requirement, 'REQ', lines));
  if (input.design.trim())
    files.set(
      path.replace(/需求文档\.md$/, '技术方案.md'),
      'DES\n' + numberDocument(input.design, 'DES', lines),
    );
  const entry = 'viking://resources/development-standards/source-map.json';
  const labels = new Map(input.scenes.map((scene, i) => ['S' + (i + 1), scene]));
  const scenes = JSON.stringify([...labels].map(([scene, { when }]) => ({ scene, when })));
  const issues: RuleIssue[] = [];
  const semantic = new Set<string>();
  const read = new Set<string>();
  const required = new Set(input.required);
  const eligible = new Set(input.eligible);
  const invalid = new Set(initial.catalog?.invalid);
  const candidates = new Set<string>();
  const offStage = new Set<string>();
  for (const id of plan.ids.keys()) {
    if (!allowed.has(id) || required.has(id) || invalid.has(id)) continue;
    (eligible.has(id) ? candidates : offStage).add(id);
  }
  let factCount = 0,
    sceneCount = 0;
  let rejected = new Map<string, Rejection>();
  let searches = 0,
    searchMs = 0,
    duplicates = 0,
    calls = 0,
    tokens: number | null = 0;
  let hits: Hit[] = [],
    proposals: Hit[] = [];
  let snapshot = initial;
  if ([...paths].some((key) => !snapshot.files.some((f) => f.path === key)))
    snapshot = await load([...paths], ctx.signal);
  let missingSkill: string | null = null;
  const usage = (total: number | undefined) => {
    calls++;
    tokens = total === undefined || tokens === null ? null : tokens + total;
  };
  const context = { ...ctx, access: isolatedAccess, tools: [] };
  const failure = (error: unknown): RuleIssue => {
    ctx.signal.throwIfAborted();
    if (
      error instanceof AppError &&
      (error.code === agentErrors.cleanup ||
        error.code === transportErrors.requestAborted ||
        error.code === ovErrors.conflict ||
        error.code === ovErrors.targetChanged)
    )
      throw error;
    const code =
      error instanceof AppError
        ? error.code
        : error instanceof SyntaxError
          ? 'JSON_INVALID'
          : error instanceof Error
            ? error.message
            : 'FAILED';
    return {
      code: isIssueCode(code)
        ? code
        : code === transportErrors.responseTooLarge
          ? 'INPUT_LIMIT'
          : 'FAILED',
      ...(error instanceof PromptFailure && error.httpStatus
        ? { httpStatus: error.httpStatus }
        : {}),
    };
  };
  async function search(query: string) {
    const start = performance.now();
    const response = await ctx.queryStandards(
      { operation: 'findStandards', stage: 'coding', entries: input.entries, query },
      ctx.signal,
    );
    ctx.signal.throwIfAborted();
    if (
      !response ||
      typeof response !== 'object' ||
      !('revision' in response) ||
      !('hits' in response) ||
      !Array.isArray(response.hits) ||
      response.hits.length > 24
    )
      throw new Error('SEARCH_FAILED');
    if (response.revision !== initial.revision) throw new AppError(ovErrors.conflict, 409);
    const found = new Set<string>();
    for (const row of Array.from<unknown>(response.hits)) {
      if (
        !row ||
        typeof row !== 'object' ||
        !('id' in row) ||
        typeof row.id !== 'string' ||
        !('uri' in row)
      )
        throw new Error('SEARCH_FAILED');
      const id = row.id;
      const topic = allowed.get(id);
      const scope = input.entries.find((s) => topic?.path.startsWith(s + '/'));
      if (
        !scope ||
        invalid.has(id) ||
        row.uri !== 'viking://resources/development-standards/items/' + scope + '/' + id + '.md'
      )
        throw new Error('SEARCH_FAILED');
      if (!eligible.has(id)) throw new Error('SEARCH_FAILED');
      found.add(id);
    }
    for (const id of [...found].slice(0, hitsPerQuery)) {
      semantic.add(id);
      candidates.add(id);
      plan.mark(id, 'semantic');
    }
    searches++;
    searchMs += performance.now() - start;
  }
  try {
    const first = documents(new Map([...files, [entry, scenes]]));
    const discoveryStart = performance.now();
    const response = await runPrompt(
      context,
      'applicableRules',
      'DevDoc · 发现候选',
      {
        documents: JSON.stringify([...files.keys()]),
        entries: JSON.stringify(input.entries),
        references: entry,
      },
      deadline,
      [first.reader],
      usage,
    );
    discoveryMs = Math.round(performance.now() - discoveryStart);
    activity = 'evidence';
    missingSkill = response.missingSkill;
    if (!first.complete()) throw new Error('NOT_READ');
    duplicates += first.duplicates();
    const found = discovery(response.content, lines, labels);
    factCount = found.factCount;
    sceneCount = found.matches.size;
    const locators = new Map<string, Set<string>>();
    for (const [key, refs] of found.matches) {
      const scene = labels.get(key);
      if (!scene) throw new Error('RESULT_SHAPE');
      for (const id of scene.ids) {
        candidates.add(id);
        plan.mark(id, 'scene');
        const positions = locators.get(id) ?? new Set<string>();
        for (const ref of refs) positions.add(ref);
        locators.set(id, positions);
        plan.conditions.set(id, [plan.conditions.get(id), scene.when].filter(Boolean).join('、'));
      }
    }
    activity = 'search';
    for (const query of found.queries) {
      try {
        await search(query);
      } catch (error) {
        failure(error);
        throw new Error('SEARCH_FAILED');
      }
    }
    // Supply source line positions only. No scene names, rankings, or prior decisions.
    activity = 'load';
    const reading = readingList([...required, ...candidates, ...offStage], input.readAlso).sort();
    for (const id of reading) {
      const row = allowed.get(id);
      if (!row) throw new AppError(ovErrors.invalidResponse, 502);
      paths.add(row.path);
    }
    if ([...paths].some((key) => !snapshot.files.some((f) => f.path === key)))
      snapshot = await load([...paths], ctx.signal);
    if (!snapshot.catalog?.complete) throw new AppError(ovErrors.invalidResponse, 502);
    const index = ruleIndex(snapshot.files);
    const materials = new Map<string, string[]>();
    for (const id of reading) {
      const rule = index.get(id);
      if (
        !rule?.body ||
        rule.path !== allowed.get(id)?.path ||
        !snapshot.catalog.active.includes(id)
      )
        throw new AppError(ovErrors.invalidResponse, 502);
      const uri = locations[rule.path][0];
      const kind = candidates.has(id)
        ? '候选'
        : required.has(id)
          ? '必读'
          : offStage.has(id)
            ? '其他阶段引用'
            : '联读';
      const group = materials.get(uri) ?? [];
      if (!group.length && rule.context) group.push(rule.context);
      group.push(kind + ' ' + id + ' ' + rule.title + '\n' + rule.body);
      materials.set(uri, group);
      read.add(id);
    }
    if (candidates.size) {
      const resources = new Map(files);
      // The verified map addresses one frozen projection. Models need not retranscribe every URI.
      const manifest = JSON.stringify({
        facts: found.facts,
        candidates: [...candidates].sort(),
        locators: Object.fromEntries([...locators].map(([id, refs]) => [id, [...refs].sort()])),
      });
      const sections = [...materials].map(([uri, body]) => [uri, ...body].join('\n\n'));
      resources.set(entry, [manifest, ...sections].join('\n\n'));
      const second = documents(resources);
      const submit = judgmentTool(candidates, lines, second.complete);
      const judgmentStart = performance.now();
      try {
        await runPrompt(
          { ...context, tools: [submit.tool] },
          'ruleJudgment',
          'DevDoc · 核对适用性',
          {
            documents: JSON.stringify([...files.keys()]),
            references: entry,
          },
          deadline,
          [second.reader],
          usage,
        );
      } finally {
        judgmentMs = Math.round(performance.now() - judgmentStart);
        activity = submit.submitted() ? 'submitted' : second.complete() ? 'read' : 'judgment';
      }
      duplicates += second.duplicates();
      const parsed = submit.result();
      if (!second.complete()) issues.push({ code: 'NOT_READ' });
      else {
        for (const id of read) plan.ids.get(id)?.add('read');
        if (!parsed) issues.push({ code: 'UNDECIDED' });
        else if (parsed.issues.length) issues.push(...parsed.issues);
        // Only the scoped tool can accept decisions. Assistant prose cannot attest to a submission.
        else {
          rejected = parsed.rejected;
          hits = [...parsed.hits.values()];
          proposals = [...parsed.pending.values()];
        }
      }
    } else for (const id of read) plan.ids.get(id)?.add('read');
    if (Date.now() >= deadline) issues.push({ code: runErrors.executionTimeout });
  } catch (error) {
    if (activity === 'discovery') discoveryMs = Math.round(performance.now() - started);
    issues.push(failure(error));
  }
  if (issues.length) {
    hits = [];
    proposals = [];
    rejected.clear();
  }
  const ranked = [...plan.ids]
    .filter(([id]) => allowed.has(id) && !invalid.has(id))
    .map(([id, sources]) => ({ rule: { id }, sources: [...sources] }));
  const unresolved = new Set(issues.length ? candidates : []);
  return {
    snapshot,
    plan,
    ranked,
    result: {
      hits,
      proposals,
      rejected,
      unresolved,
      warning: issues.length ? ('fallback' as const) : null,
      diagnostics:
        issues.length || missingSkill
          ? {
              issues: issues.slice(0, 32),
              confirmed: hits.length,
              unchecked: unresolved.size,
              ...(missingSkill ? { missingSkill } : {}),
            }
          : undefined,
    },
    stats: {
      facts: factCount,
      scenes: sceneCount,
      documents: files.size,
      read: read.size,
      searches,
      topics: semantic.size,
      discoveryMs,
      judgmentMs,
      activity,
      searchMs: Math.round(searchMs),
      agentMs: Math.round(performance.now() - started),
      totalMs: 0,
      calls,
      tokens: calls ? tokens : null,
      duplicates,
    },
  };
}
