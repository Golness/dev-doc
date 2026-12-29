import { isDeepStrictEqual } from 'node:util';
import { isCode } from '../shared/ruleCatalog';
import { defineTool } from './execution/tools';
import { AppError } from '../shared/errors';
import { agentErrors } from '../shared/errors/agent';
import { rejectionCategories } from '../shared/ruleBasis';
import { readMatches } from './ruleEvidence';

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const names = ['applicable', 'pending', 'rejected', 'remove'];
const list = (of: object) => ({ type: 'array', maxItems: 4096, items: of });
const text = { type: 'string' };

function unpack(raw: unknown) {
  if (!record(raw) || Object.keys(raw).some((k) => !names.includes(k)) || !record(raw.rejected))
    return;
  const rows: Record<string, unknown>[] = [];
  for (const decision of ['applicable', 'pending']) {
    const data = raw[decision];
    if (!Array.isArray(data)) return;
    for (const item of data) {
      if (!record(item) || Object.keys(item).some((k) => !['id', 'reason', 'refs'].includes(k)))
        return;
      rows.push({ ...item, decision });
    }
  }
  for (const [category, ids] of Object.entries(raw.rejected)) {
    if (!rejectionCategories.some((c) => c === category) || !Array.isArray(ids)) return;
    for (const id of ids) rows.push({ id, decision: 'rejected', category });
  }
  const remove = raw.remove === undefined ? [] : raw.remove;
  if (!Array.isArray(remove) || !remove.every((x) => typeof x === 'string') || rows.length > 4096)
    return;
  return { rows, remove };
}
export function judgmentTool(
  candidates: Set<string>,
  lines: Map<string, string>,
  complete: () => boolean,
) {
  let retained: Record<string, unknown>[] = [];
  let parsed: ReturnType<typeof readMatches> | undefined;
  let closed = false;
  let remove: string[] = [];
  const id = { type: 'string', enum: [...candidates].sort() };
  const facts = list({
    type: 'object',
    required: ['id', 'refs', 'reason'],
    additionalProperties: false,
    properties: { id, refs: list(text), reason: text },
  });
  const rejected = {
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(rejectionCategories.map((c) => [c, list(id)])),
  };
  const tool = defineTool(
    {
      name: 'devdoc_submit',
      description:
        'Submit every candidate exactly once. For one correction return only requested IDs and acknowledge unlisted IDs in remove.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['applicable', 'pending', 'rejected'],
        properties: { applicable: facts, pending: facts, rejected, remove: list(text) },
      },
    },
    (raw) => raw,
    async (raw, signal) => {
      signal.throwIfAborted();
      if (closed || !complete()) throw new AppError(agentErrors.scope, 403);
      const retry = parsed !== undefined;
      const chunk = unpack(raw);
      const invalid = (code: 'RESULT_SHAPE' | 'RULE_ID') => {
        closed = true;
        const previous = parsed?.issues ?? [];
        parsed = {
          hits: new Map(),
          pending: new Map(),
          rejected: new Map(),
          issues: [{ code }, ...previous.filter((issue) => issue.code !== code)],
        };
        return 'rejected';
      };
      if (!chunk) return invalid('RESULT_SHAPE');
      if (chunk.remove.length !== remove.length || !remove.every((id) => chunk.remove.includes(id)))
        return invalid('RULE_ID');
      // A complete retransmission may repeat sealed rows, never modify them.
      let all = [...retained, ...chunk.rows];
      if (retry && retained.length && chunk.rows.length === candidates.size) {
        const rows = new Map(chunk.rows.map((row) => [row.id, row]));
        if (retained.every((row) => isDeepStrictEqual(row, rows.get(row.id)))) all = chunk.rows;
      }
      if (all.some((r) => !isCode(r.id))) return invalid('RULE_ID');
      const known = all.filter((r) => typeof r.id === 'string' && candidates.has(r.id));
      remove = [
        ...new Set(
          all.flatMap((r) => (typeof r.id === 'string' && !candidates.has(r.id) ? [r.id] : [])),
        ),
      ].sort();
      parsed = readMatches({ decisions: known }, candidates, lines);
      const issues = [...parsed.issues];
      if (remove.length) {
        parsed.hits.clear();
        parsed.pending.clear();
        parsed.rejected.clear();
        parsed.issues.push({ code: 'RULE_ID' });
      }
      if (!parsed.issues.length) {
        closed = true;
        return 'accepted';
      }
      if (retry || issues.some((i) => !i.rule)) {
        closed = true;
        return 'rejected';
      }
      const wrong = new Set(issues.map((i) => i.rule));
      retained = known.filter((r) => typeof r.id === 'string' && !wrong.has(r.id));
      return JSON.stringify({
        correct: issues,
        remove,
        instruction:
          '只补交 correct 中的编号一次，其他项已锁定。仍用 devdoc_submit，必须提供 applicable、pending、rejected，空分区分别填 []、[]、{}。原样带回 remove 数组。不要提交 correct 或 instruction。收到 accepted 或 rejected 均立即结束。',
      });
    },
  );
  return { tool, result: () => parsed, submitted: () => parsed !== undefined };
}
