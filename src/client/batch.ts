import type { TaskPlan } from '../shared/taskPlan';
export function closure(plan: TaskPlan, selected: string[]) {
  const all = new Set(selected);
  const map = new Map(plan.tasks.map((t) => [t.id, t]));
  for (const id of all) for (const dep of map.get(id)?.dependsOn ?? []) all.add(dep);
  return all;
}
export function suggested(plan: TaskPlan, ids: Set<string>) {
  return [
    ...new Set(
      plan.tasks
        .filter((t) => ids.has(t.id))
        .flatMap((t) => t.sources.map((n) => plan.evidence[n - 1].path)),
    ),
  ].join('\n');
}

export function consumers(plan: TaskPlan, ids: Set<string>) {
  const touched = new Set(ids);
  for (let n = -1; n !== touched.size; ) {
    n = touched.size;
    for (const row of plan.tasks)
      if (row.dependsOn.some((x) => touched.has(x))) touched.add(row.id);
  }
  return plan.tasks.filter((row) => touched.has(row.id) && !ids.has(row.id));
}
