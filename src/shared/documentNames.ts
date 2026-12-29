/** Persistent filenames are part of the Worker contract, independent of UI locale. */
export const documentSorts = ['name', 'oldest', 'newest'] as const;
export const writingTypes = ['requirement', 'design'] as const;
export type WritingType = (typeof writingTypes)[number];
export function isWritingType(value: unknown): value is WritingType {
  return writingTypes.some((type) => type === value);
}

export const writingSuffixes = {
  requirement: '需求文档',
  design: '技术方案',
} as const satisfies Record<WritingType, string>;

export function writingPath(title: string, suffix: string) {
  return `${title}-${suffix}.md`;
}

export function requirementPath(title: string) {
  return writingPath(title, writingSuffixes.requirement);
}

/** The solution stage always pairs the document selected by the user, even off branch. */
export function designFor(requirement: string) {
  return requirement.replace(/需求文档\.md$/u, '技术方案.md');
}

export function requirementFor(path: string) {
  if (/[\\/]/.test(path)) return;
  for (const suffix of Object.values(writingSuffixes)) {
    const ending = suffix + '.md';
    if (path === ending || path.endsWith('-' + ending))
      return path.slice(0, -ending.length) + writingSuffixes.requirement + '.md';
  }
}

export function matchesWritingType(path: string, type: WritingType) {
  const suffix = writingSuffixes[type] + '.md';
  return !path.includes('/') && (path === suffix || path.endsWith('-' + suffix));
}
