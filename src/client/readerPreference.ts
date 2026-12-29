import * as React from 'react';

// Only non-sensitive display preferences belong in shared browser storage.
export function useReaderPreference(key: 'wide' | 'pinned') {
  const name = 'dev-doc.reader.' + key;
  const [value, update] = React.useState(() => {
    const fallback = key === 'wide';
    try {
      const stored = window.localStorage.getItem(name);
      return stored === 'true' || stored === 'false' ? stored === 'true' : fallback;
    } catch {
      return fallback;
    }
  });
  return [
    value,
    () => {
      update(!value);
      try {
        window.localStorage.setItem(name, String(!value));
      } catch {
        // Storage access may be disabled. Keep the view usable in memory.
      }
    },
  ] as const;
}
