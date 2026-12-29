import { isStage } from './workTabs';
import type { Workspace } from '../shared/workspace';
import { matchesWritingType, requirementFor } from '../shared/documentNames';
import type { WorkTab } from './workTabs';
import type { DocumentDraft } from './drafts';
import type { FileViewMemory } from './fileMemory';
import { raster } from './draftImages';

export interface SessionView {
  tabs: WorkTab[];
  current: string;
  recent?: string[];
}
export interface Recovery extends SessionView {
  drafts: Map<string, DocumentDraft>;
}
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 4096;
const path = (v: unknown): v is string =>
  text(v) &&
  v.length > 0 &&
  v.split('/').every((s) => s && s !== '.' && s !== '..' && !/[\\:\0]/.test(s));
function positions(value: unknown) {
  const result = new Map<string, number>();
  if (value instanceof Map)
    for (const [key, offset] of value) {
      if (text(key) && typeof offset === 'number' && Number.isFinite(offset) && offset >= 0)
        result.set(key, offset);
    }
  return result;
}
function scrollOffset(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
function files(value: unknown): FileViewMemory {
  if (!object(value)) return {};
  const { active, query, ext, type, sort, width, detailed, expanded, retained } = value;
  return {
    active: path(active) ? active : undefined,
    query: text(query) ? query : '',
    ext: text(ext) ? ext : 'all',
    type: text(type) ? type : 'all',
    sort: sort === 'oldest' || sort === 'name' || sort === 'newest' ? sort : undefined,
    width: typeof width === 'number' && Number.isFinite(width) ? width : undefined,
    detailed: detailed === true,
    collapsed: typeof value.collapsed === 'boolean' ? value.collapsed : undefined,
    treeScroll: object(value.treeScroll)
      ? {
          all: scrollOffset(value.treeScroll.all),
          filtered: scrollOffset(value.treeScroll.filtered),
        }
      : undefined,
    positions: positions(value.positions),
    expanded: new Set(expanded instanceof Set ? [...expanded].filter(path) : []),
    retained: Array.isArray(retained) ? [...new Set(retained.filter(path))] : [],
  };
}

/** Restore view preferences only for exact registry identities. Reopening still inspects the live project. */
export function decodeRecovery(input: unknown, workspaces: Workspace[]): Recovery {
  const tabs: WorkTab[] = [];
  const drafts = new Map<string, DocumentDraft>();
  const registered = (id: unknown, root: unknown) =>
    workspaces.some((item) => item.id === id && item.path === root);
  if (input === undefined) return { tabs, current: '', drafts };
  if (
    !object(input) ||
    input.schema !== 1 ||
    !Array.isArray(input.tabs) ||
    !(input.drafts instanceof Map)
  )
    throw new Error('INVALID_DESK_SNAPSHOT');
  for (const item of input.tabs) {
    if (!object(item)) continue;
    const { workspaceId, root, project, directory, page, pinned } = item;
    if (
      !text(workspaceId) ||
      !text(root) ||
      !registered(workspaceId, root) ||
      !(project === '.' || path(project)) ||
      !path(directory)
    )
      continue;
    const id = JSON.stringify([workspaceId, root, project, directory]);
    // Old writing tabs addressed the design file directly, including task deep links.
    const legacyDesign = page === 'writing' && item.writingType === 'design';
    const writingPath = path(item.writingPath) ? item.writingPath : undefined;
    const requirementPath =
      path(item.requirementPath) && matchesWritingType(item.requirementPath, 'requirement')
        ? item.requirementPath
        : undefined;
    if (!tabs.some((tab) => tab.id === id))
      tabs.push({
        id,
        workspaceId,
        root,
        project,
        directory,
        page: legacyDesign ? 'solution' : isStage(page) || page === 'writing' ? page : 'files',
        pinned: pinned === true,
        editingDesign: legacyDesign || (page === 'solution' && item.editingDesign === true),
        writingPath:
          !legacyDesign && writingPath && matchesWritingType(writingPath, 'requirement')
            ? writingPath
            : undefined,
        requirementPath: legacyDesign
          ? writingPath && matchesWritingType(writingPath, 'design')
            ? requirementFor(writingPath)
            : undefined
          : requirementPath,
        files: files(item.files),
        positions: positions(item.positions),
      });
  }
  for (const [key, draft] of input.drafts) {
    if (typeof key !== 'string' || !object(draft)) throw new Error('INVALID_DESK_DRAFT');
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== 5 || !registered(parts[0], parts[1])) continue;
    const { saved, text: body, mode, modifiedAt, expectedBranch, exists } = draft;
    if (
      !(parts[2] === '.' || path(parts[2])) ||
      !path(parts[3]) ||
      !path(parts[4]) ||
      typeof saved !== 'string' ||
      typeof body !== 'string' ||
      (mode !== 'preview' && mode !== 'edit') ||
      (exists !== undefined && typeof exists !== 'boolean') ||
      (expectedBranch !== undefined && !text(expectedBranch))
    )
      throw new Error('INVALID_DESK_DRAFT');
    const images: Record<string, string> = {};
    if (object(draft.images))
      for (const [source, data] of Object.entries(draft.images)) {
        if (
          !/^devdoc-draft\/[a-f0-9]{32}\.(png|jpg|gif|webp)$/.test(source) ||
          typeof data !== 'string' ||
          !source.endsWith('.' + raster(data).ext)
        )
          throw new Error('INVALID_DESK_IMAGE');
        images[source] = data;
      }
    drafts.set(key, {
      saved,
      text: body,
      mode,
      exists,
      expectedBranch,
      images,
      modifiedAt: typeof modifiedAt === 'number' ? modifiedAt : undefined,
    });
  }
  const ids = new Set(tabs.map((tab) => tab.id));
  const recent = Array.isArray(input.recent)
    ? [...new Set(input.recent.filter((id): id is string => text(id) && ids.has(id)))]
    : [];
  const current =
    typeof input.current === 'string' && input.current
      ? ids.has(input.current)
        ? input.current
        : (recent[0] ?? tabs[0]?.id ?? '')
      : '';
  return { tabs, current, drafts, recent };
}

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

/** A revision check inside the write transaction prevents another window from replacing unseen drafts. */
export class RecoveryStore {
  private revision = 0;
  private db?: IDBDatabase;
  private timer?: number;
  private pending?: Recovery;
  private writing = false;
  private closing = false;
  private failed = false;
  constructor(
    readonly scope: string,
    private readonly onError: () => void,
    private readonly onCommit?: (entries: ReadonlyMap<string, DocumentDraft>) => void,
  ) {}
  async load(workspaces: Workspace[]) {
    const opening = indexedDB.open('devdoc-view-' + this.scope, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('state');
    const db = await request(opening);
    if (this.closing) {
      db.close();
      return;
    }
    this.db = db;
    db.onversionchange = () => {
      db.close();
      this.fail();
    };
    const value: unknown = await request(
      db.transaction('state').objectStore('state').get('current'),
    );
    if (object(value) && typeof value.revision === 'number') this.revision = value.revision;
    if (this.closing) return;
    const result = decodeRecovery(value, workspaces);
    window.addEventListener('pagehide', this.flush);
    document.addEventListener('visibilitychange', this.flush);
    return result;
  }
  schedule(snapshot: Recovery) {
    if (!this.db || this.failed || this.closing) return;
    this.pending = snapshot;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(this.flush, 350);
  }
  private fail = () => {
    this.failed = true;
    this.db?.close();
    this.onError();
  };
  flush = () => {
    window.clearTimeout(this.timer);
    if (this.writing || !this.db || this.failed) return;
    if (!this.pending) {
      if (this.closing) this.db.close();
      return;
    }
    const snapshot = this.pending;
    this.pending = undefined;
    this.writing = true;
    try {
      const tx = this.db.transaction('state', 'readwrite');
      const store = tx.objectStore('state');
      tx.onabort = this.fail;
      tx.oncomplete = () => {
        this.revision++;
        if (!this.closing) this.onCommit?.(snapshot.drafts);
        this.writing = false;
        this.flush();
      };
      const version = store.get('revision');
      version.onsuccess = () => {
        if ((version.result ?? 0) !== this.revision) {
          tx.abort();
          return;
        }
        try {
          store.put({ ...snapshot, schema: 1, revision: this.revision + 1 }, 'current');
          store.put(this.revision + 1, 'revision');
        } catch {
          tx.abort();
        }
      };
    } catch {
      this.fail();
    }
  };
  close() {
    this.closing = true;
    window.removeEventListener('pagehide', this.flush);
    document.removeEventListener('visibilitychange', this.flush);
    this.flush();
  }
}
