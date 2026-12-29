import type { Rule } from '../shared/ruleCatalog';

export function matches(rule: Rule | undefined, query: string) {
  return !!rule && [rule.title, rule.path, rule.body].some((s) => s.toLowerCase().includes(query));
}
