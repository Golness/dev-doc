import * as React from 'react';

/** Discovery is optional. Its failure must not prevent saving unrelated fields. */
export function useSettingsCatalog<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [catalog, setCatalog] = React.useState<T>();
  const [loading, setLoading] = React.useState(true);
  const [failed, setFailed] = React.useState(false);
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setFailed(false);
    void load(signal)
      .then((result) => {
        if (!signal.aborted) setCatalog(result);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [load, revision]);
  return { catalog, loading, failed, refresh };
}
