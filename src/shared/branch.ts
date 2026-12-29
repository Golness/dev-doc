/** HTML length caps are a first pass. Rust enforces the UTF-8 byte count. */
export const MAX_SEGMENT_BYTES = 180;
export const MIN_BRANCH_YEAR = 1970;
export const MAX_BRANCH_YEAR = 9999;

export const branchKinds = ['feature', 'hotfix'] as const;
export type BranchKind = (typeof branchKinds)[number];

export function isBranchKind(value: unknown): value is BranchKind {
  return branchKinds.some((kind) => value === kind);
}

/** Preview the domain formatter; Rust validates names and performs Git operations. */
export function branchName(
  kind: BranchKind,
  developer: string,
  date: string,
  title: string,
): string {
  const slug = title.replace(/\s/g, '-').replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, '');
  return `${kind}/${developer}/${date}-${slug}`;
}
