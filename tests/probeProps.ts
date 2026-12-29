import { RuleRuns, type RuleProps } from '../src/client/ruleRuns';
import * as React from 'react';
import { ProbeStore, type ProbeProps } from '../src/client/probes';
import { requestWriting } from '../src/client/agentRequests';
import { WritingDrafts, type WritingProps } from '../src/client/writingDrafts';

/** Bind the selector the same way the DSH Slot host does in production. */
export function probeProps(): ProbeProps & WritingProps & RuleProps {
  const probes = new ProbeStore();
  const rules = new RuleRuns();
  const writing = new WritingDrafts(requestWriting);
  return {
    rules,
    useRules: (select) => select(React.useSyncExternalStore(rules.subscribe, rules.getSnapshot)),
    writing,
    useWriting: (select) =>
      select(React.useSyncExternalStore(writing.subscribe, writing.getSnapshot)),
    probes,
    useProbe: (select) => select(React.useSyncExternalStore(probes.subscribe, probes.getSnapshot)),
  };
}
