import { count, invalid, object, textValue } from './agentValues';
import { codes as ruleCodes } from './ruleCatalog';
export { ruleCodes };
export function ruleCoverage(raw: unknown) {
  const v = object(raw, 'total blocked excluded');
  const total = count(v.total, 4096),
    blocked = ruleCodes(v.blocked),
    excluded = ruleCodes(v.excluded);
  if (blocked.length + excluded.length > total || excluded.some((code) => blocked.includes(code)))
    return invalid();
  return { total, blocked, excluded };
}
export function proofGroup(raw: unknown) {
  const v = object(raw, 'codes path line kind detail');
  const codes = ruleCodes(v.codes);
  const kind = v.kind;
  if (
    !codes.length ||
    (kind !== 'applied' && kind !== 'existing' && kind !== 'outside' && kind !== 'test')
  )
    return invalid();
  return {
    codes,
    path: textValue(v.path, 512),
    line: count(v.line) || invalid(),
    kind,
    detail: textValue(v.detail, 1024),
  };
}
export type ProofGroup = ReturnType<typeof proofGroup>;
export function proofGroups(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 4096) return invalid();
  return raw.map(proofGroup);
}
