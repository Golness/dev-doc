import * as React from 'react';
import { WritingContext, type WritingProps } from './writingDrafts';
const empty: NonNullable<WritingProps['useWriting']> = (select) => select(new Map());
export function useRunningDocuments() {
  const { useWriting = empty } = React.useContext(WritingContext);
  const snapshot = useWriting((entries) => entries);
  const latest = React.useRef(snapshot);
  latest.current = snapshot;
  return React.useCallback((key: string) => latest.current.get(key)?.phase === 'running', []);
}
