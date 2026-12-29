import { RecoveryStore, type SessionView } from './recovery';
import { referencedImages } from './draftImages';
import type { Workspace } from '../shared/workspace';
/** Unsaved UI state belongs to one plugin instance, independently of mounted sessions. */
export interface DocumentDraft {
  /** Original server baseline for conflict detection, even after an external file change. */
  readonly saved: string;
  readonly text: string;
  readonly mode: 'preview' | 'edit';
  readonly exists?: boolean;
  readonly expectedBranch?: string;
  readonly images?: Readonly<Record<string, string>>;
  readonly modifiedAt?: number;
}

/** A mounted directory owns this snapshot; saving is never persisted as a restored draft. */
export interface DocumentEditorState extends DocumentDraft {
  busy: boolean;
}

interface DraftState {
  readonly entries: ReadonlyMap<string, DocumentDraft>;
}

/**
 * Instance-local drafts survive directory unmounts until discarded or the plugin is disposed.
 * Callers scope keys by workspace identity/path, document root, directory and file path.
 * Setting a clean snapshot evicts it; restored drafts retain their original server baseline.
 */
export class DocumentDrafts {
  private state: DraftState = { entries: new Map() };
  private store?: RecoveryStore;
  private view?: SessionView;
  private failure = false;
  private persisted = new Map<string, { draft: DocumentDraft; time: number }>();
  persistedAt(key: string) {
    const last = this.persisted.get(key);
    if (last && last.draft === this.get(key)) return last.time;
    return undefined;
  }
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  hasFailure = () => this.failure;
  snapshot = () => this.state;
  private notify = () => {
    for (const listener of this.listeners) listener();
  };
  private warn = () => {
    this.failure = true;
    for (const report of this.listeners) report();
  };
  async restore(scope: string, workspaces: Workspace[], signal: AbortSignal) {
    if (this.store?.scope === scope && this.view) return this.view;
    if (this.store) {
      this.store.close();
      if (this.store.scope !== scope) {
        this.state = { entries: new Map() };
        this.view = undefined;
      }
    }
    this.persisted.clear();
    this.failure = false;
    const store = new RecoveryStore(
      scope,
      () => {
        if (this.store === store) this.warn();
      },
      (entries) => {
        if (this.store !== store) return;
        const committed = Date.now();
        const keep = new Map<string, { draft: DocumentDraft; time: number }>();
        for (const [key, draft] of entries) {
          if (this.get(key) !== draft) continue;
          const prior = this.persisted.get(key);
          keep.set(key, prior?.draft === draft ? prior : { draft, time: committed });
        }
        this.persisted = keep;
        this.notify();
      },
    );
    this.store = store;
    try {
      const result = await store.load(workspaces);
      if (signal.aborted || this.store !== store || !result) {
        store.close();
        return;
      }
      this.state = { entries: result.drafts };
      for (const [key, draft] of result.drafts)
        if (draft.modifiedAt) this.persisted.set(key, { draft, time: draft.modifiedAt });
      this.view = { tabs: result.tabs, current: result.current, recent: result.recent };
      return this.view;
    } catch {
      store.close();
      if (!signal.aborted) this.warn();
    }
  }
  remember(view: SessionView) {
    if (!this.store) return;
    this.view = view;
    this.schedule();
  }
  schedule() {
    if (this.view) this.store?.schedule({ ...this.view, drafts: new Map(this.state.entries) });
  }
  flush = () => this.store?.flush();

  get(key: string): DocumentDraft | undefined {
    return this.state.entries.get(key);
  }

  set(key: string, draft: DocumentDraft): void {
    const entries = new Map(this.state.entries);
    if (draft.text === draft.saved) {
      if (!entries.has(key)) return;
      entries.delete(key);
    } else {
      const previous = entries.get(key);
      entries.set(key, {
        ...draft,
        images: referencedImages(draft),
        modifiedAt: previous?.text === draft.text ? previous.modifiedAt : Date.now(),
      });
    }
    this.state = { entries };
    this.schedule();
    this.notify();
  }

  discard(key: string): void {
    const entries = new Map(this.state.entries);
    entries.delete(key);
    this.state = { entries };
    this.schedule();
    this.notify();
  }

  paths(scope: readonly string[]): string[] {
    const prefix = JSON.stringify(scope).slice(0, -1) + ',';
    const paths: string[] = [];
    for (const key of this.state.entries.keys()) {
      if (!key.startsWith(prefix)) continue;
      const tuple: unknown = JSON.parse(key);
      if (
        Array.isArray(tuple) &&
        tuple.length === scope.length + 1 &&
        typeof tuple[scope.length] === 'string'
      )
        paths.push(tuple[scope.length]);
    }
    return paths;
  }

  get dirty() {
    return this.state.entries.size > 0;
  }

  clear(): void {
    this.persisted.clear();
    this.store?.close();
    this.store = undefined;
    this.view = undefined;
    this.state = { entries: new Map() };
  }
}
