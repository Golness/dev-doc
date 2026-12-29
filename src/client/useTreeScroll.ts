import * as React from 'react';

// Track each list independently. A shorter result list may clamp scrollTop before layout effects.
export function useTreeScroll(
  filtered: boolean,
  loading: boolean,
  memory?: { treeScroll?: { all: number; filtered: number } },
) {
  const list = React.useRef<HTMLDivElement>(null);
  const offsets = React.useRef(memory?.treeScroll ?? { all: 0, filtered: 0 });
  const key = filtered ? 'filtered' : 'all';
  React.useLayoutEffect(() => {
    const element = list.current;
    if (!element || loading) return;
    if (memory) memory.treeScroll = offsets.current;
    element.scrollTop = offsets.current[key];
    const remember = () => {
      offsets.current[key] = element.scrollTop;
    };
    element.addEventListener('scroll', remember);
    return () => element.removeEventListener('scroll', remember);
  }, [key, loading, memory]);
  return list;
}
