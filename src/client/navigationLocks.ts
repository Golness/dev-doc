export interface NavigationLock {
  readonly workspace: { readonly id: string; readonly title: string };
  readonly feature: string;
  readonly resource:
    | { readonly kind: 'file'; readonly path: string }
    | { readonly kind: 'settings' };
  readonly state: 'dirty' | 'saving' | 'loading';
}

/** One panel owns this registry. Owners can replace or release only their own entry. */
export class NavigationLocks {
  private entries = new Map<symbol, NavigationLock>();
  private snapshot: ReadonlyArray<NavigationLock> = [];
  private listeners = new Set<() => void>();
  readonly getSnapshot = () => this.snapshot;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  readonly isLocked = () => this.entries.size > 0;
  report(owner: symbol, entry: NavigationLock | null): void {
    if (!entry && !this.entries.has(owner)) return;
    if (entry)
      this.entries.set(owner, {
        ...entry,
        workspace: { ...entry.workspace },
        resource: { ...entry.resource },
      });
    else this.entries.delete(owner);
    this.snapshot = Array.from(this.entries.values());
    for (const listener of this.listeners) listener();
  }
}
