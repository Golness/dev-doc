import * as React from 'react';

// A drawer and a floating outline share a single slot within this reader only.
const Scope = React.createContext<React.MutableRefObject<(() => void) | undefined> | null>(null);
export function ReadingPanels({ children }: { children: React.ReactNode }) {
  const owner = React.useRef<() => void>(undefined);
  return <Scope.Provider value={owner}>{children}</Scope.Provider>;
}
export function useReadingPanel(open: boolean, close: () => void) {
  const owner = React.useContext(Scope);
  const latest = React.useRef(close);
  latest.current = close;
  React.useLayoutEffect(() => {
    if (!owner || !open) return;
    const release = () => latest.current();
    owner.current?.();
    owner.current = release;
    return () => {
      if (owner.current === release) owner.current = undefined;
    };
  }, [open, owner]);
}
