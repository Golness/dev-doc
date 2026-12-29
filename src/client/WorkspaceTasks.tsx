import { SolutionContext, useSolutionTasks } from './solutionTasks';
import * as React from 'react';
import { AgentTaskTray, type OpenSubagent } from './AgentTaskTray';
import { type WorkspaceTask, useTaskList, type TaskScope, taskIndicators } from './taskModel';
import type { Translate } from './locale';

const Tasks = React.createContext<readonly WorkspaceTask[]>([]);
export function useWorkspaceTasks() {
  return React.useContext(Tasks);
}
export function WorkspaceTaskScope({ children, ...props }: React.PropsWithChildren<TaskScope>) {
  const tasks = useTaskList(props);
  const solutions = useSolutionTasks(props);
  return (
    <SolutionContext.Provider value={solutions}>
      <Tasks.Provider value={[...tasks, ...solutions.tasks]}>{children}</Tasks.Provider>
    </SolutionContext.Provider>
  );
}
export function useTaskIndicators(t: Translate) {
  return taskIndicators(React.useContext(Tasks), t);
}
export function WorkspaceTasks({ t, openSubagent }: { t: Translate; openSubagent?: OpenSubagent }) {
  const tasks = React.useContext(Tasks);
  return tasks.length ? <AgentTaskTray tasks={tasks} t={t} openSubagent={openSubagent} /> : null;
}
