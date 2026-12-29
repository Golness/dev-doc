import * as React from 'react';
import type { Workspace } from '../shared/workspace';
import type { DocumentDrafts } from './drafts';
import type { FileViewMemory } from './fileMemory';

import { requirementFor, type WritingType } from '../shared/documentNames';
export const stages = [
  'requirement',
  'rules',
  'solution',
  'taskPlan',
  'coding',
  'delivery',
] as const;
export type Stage = (typeof stages)[number];
export type Page = 'files' | 'writing' | Stage;
export function isStage(value: unknown): value is Stage {
  return stages.some((stage) => stage === value);
}
export function tabKey(workspace: Workspace, project: string, directory: string) {
  return JSON.stringify([workspace.id, workspace.path, project, directory]);
}
export interface WorkTab {
  id: string;
  workspaceId: string;
  root: string;
  project: string;
  directory: string;
  page: Page;
  pinned: boolean;
  editingDesign?: boolean;
  writingPath?: string;
  requirementPath?: string;
  revision?: number;
  files: FileViewMemory;
  positions: Map<string, number>;
}
function ordered(tabs: WorkTab[]) {
  return tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
}
export function useWorkTabs(drafts: DocumentDrafts, workspaces: Workspace[]) {
  const [tabs, setTabs] = React.useState<WorkTab[]>([]);
  const [current, setCurrent] = React.useState('');
  const recent = React.useRef<string[]>([]);
  const active = tabs.find((tab) => tab.id === current);
  function activate(id: string) {
    recent.current = [id, ...recent.current.filter((key) => key !== id)];
    setCurrent(id);
  }
  function open(
    workspace: Workspace,
    project: string,
    directory: string,
    requested?: Page,
    writingType?: WritingType,
    fallback: Page = 'files',
    sourcePath?: string,
  ) {
    const id = tabKey(workspace, project, directory);
    const previous = tabs.find((item) => item.id === id);
    const editor = writingType === 'design';
    const page = editor ? 'solution' : (requested ?? previous?.page ?? fallback);
    const editingDesign =
      page === 'solution' && (editor || (!requested && previous?.editingDesign));
    const source =
      page === 'writing' && writingType
        ? { writingPath: sourcePath }
        : isStage(page) && sourcePath
          ? { requirementPath: editor ? requirementFor(sourcePath) : sourcePath }
          : {};
    setTabs((prev) =>
      prev.some((tab) => tab.id === id)
        ? prev.map((tab) => (tab.id === id ? { ...tab, ...source, page, editingDesign } : tab))
        : [
            ...prev,
            {
              id,
              workspaceId: workspace.id,
              root: workspace.path,
              project,
              directory,
              page,
              pinned: false,
              editingDesign,
              ...source,
              files: {},
              positions: new Map(),
            },
          ],
    );
    activate(id);
    return page;
  }
  function close(id: string) {
    const remaining = tabs.filter((tab) => tab.id !== id);
    setTabs(remaining);
    recent.current = recent.current.filter((key) => key !== id);
    if (id !== current) return active;
    const next = recent.current
      .map((key) => remaining.find((tab) => tab.id === key))
      .find((tab) => tab && available(tab));
    setCurrent(next?.id ?? '');
    return next;
  }
  function available(tab: WorkTab) {
    return workspaces.some((item) => item.id === tab.workspaceId && item.path === tab.root);
  }
  function move(from: string, to: string) {
    setTabs((prev) => {
      const a = prev.findIndex((tab) => tab.id === from),
        b = prev.findIndex((tab) => tab.id === to);
      if (a < 0 || b < 0 || a === b) return prev;
      const copy = [...prev];
      copy.splice(b, 0, ...copy.splice(a, 1));
      return ordered(copy);
    });
  }
  return {
    tabs,
    current,
    recent: recent.current,
    restore(view: { tabs: WorkTab[]; current: string; recent?: string[] }) {
      setTabs(ordered(view.tabs));
      setCurrent(view.current);
      recent.current = [
        ...new Set([view.current, ...(view.recent ?? []), ...view.tabs.map((tab) => tab.id)]),
      ].filter(Boolean);
    },
    active,
    latest(workspaceId: string) {
      return recent.current
        .map((id) => tabs.find((tab) => tab.id === id))
        .find((tab) => tab && tab.workspaceId === workspaceId && available(tab));
    },
    activate,
    available,
    open,
    close,
    move,
    clearSelection: () => setCurrent(''),
    changePage: (page: Page) =>
      setTabs((prev) =>
        prev.map((tab) => (tab.id === current ? { ...tab, page, editingDesign: false } : tab)),
      ),
    refresh: (id: string) =>
      setTabs((items) =>
        items.map((tab) => (tab.id === id ? { ...tab, revision: (tab.revision ?? 0) + 1 } : tab)),
      ),
    pin: (id: string) =>
      setTabs((prev) =>
        ordered(prev.map((tab) => (tab.id === id ? { ...tab, pinned: !tab.pinned } : tab))),
      ),
    dirty: (tab: WorkTab) => drafts.paths([tab.workspaceId, tab.root, tab.project, tab.directory]),
  };
}
export type WorkTabs = ReturnType<typeof useWorkTabs>;
