import * as React from 'react';
import { NavigationLocks, type NavigationLock } from './navigationLocks';

export const NavigationLockContext = React.createContext<NavigationLocks | null>(null);

/** Each editing entry owns a token. Late callbacks cannot restore an unmounted owner's lock. */
export function useNavigationLock() {
  const shared = React.useContext(NavigationLockContext);
  const [local] = React.useState(() => new NavigationLocks());
  const locks = shared ?? local;
  const [owner] = React.useState(() => Symbol('navigation-lock-owner'));
  const mounted = React.useRef(false);
  React.useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      locks.report(owner, null);
    };
  }, [locks, owner]);
  return React.useCallback(
    (entry: NavigationLock | null) => {
      if (mounted.current) locks.report(owner, entry);
    },
    [locks, owner],
  );
}
