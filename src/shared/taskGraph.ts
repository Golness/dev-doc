import type { CodingTask } from './taskPlan';

/** Levels reflect declared dependencies, never a guarantee of conflict-free scheduling. */
export function taskGraph(tasks: readonly CodingTask[], pointCount: number) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const coverage = Array.from({ length: pointCount }, () => [] as string[]);
  const missing: string[] = [],
    order = new Map<string, number>(),
    path: string[] = [],
    active = new Set<string>();
  const cycles: string[][] = [];
  function visit(id: string): number {
    const known = order.get(id);
    if (known !== undefined) return known;
    if (active.has(id)) {
      cycles.push([...path.slice(path.indexOf(id)), id]);
      return 0;
    }
    const task = byId.get(id);
    if (!task) {
      missing.push(id);
      return 0;
    }
    active.add(id);
    path.push(id);
    let level = 0;
    for (const dep of task.dependsOn) level = Math.max(level, 1 + visit(dep));
    path.pop();
    active.delete(id);
    order.set(id, level);
    return level;
  }
  const groups: string[][] = [];
  const incomplete = new Set<string>();
  for (const t of tasks) {
    const depth = visit(t.id);
    (groups[depth] ??= []).push(t.id);
    if (
      !t.title.trim() ||
      !t.goal.trim() ||
      !t.scope.trim() ||
      !t.acceptance.trim() ||
      !t.sections.length ||
      !t.sources.length ||
      !t.points.length
    )
      incomplete.add(t.id);
    for (const p of t.points) {
      const row = coverage[p - 1];
      if (row) row.push(t.id);
      else incomplete.add(t.id);
    }
  }
  const uncovered = coverage.flatMap((ids, i) => (ids.length ? [] : [i + 1]));
  const ok =
    tasks.length > 0 &&
    byId.size === tasks.length &&
    !incomplete.size &&
    !uncovered.length &&
    !missing.length &&
    !cycles.length;
  return {
    ok,
    incomplete,
    coverage,
    uncovered,
    cycles,
    missing,
    groups: cycles.length || missing.length ? [] : groups,
  };
}
