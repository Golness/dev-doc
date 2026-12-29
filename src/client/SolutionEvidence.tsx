import * as React from 'react';
import { Skeleton } from './StateGuide';
import type { SourceEvidence, SolutionTarget } from '../shared/solution';
import type { request } from './api';
import { DisclosureTrigger } from './Controls';
import type { Translate } from './locale';
import { errorText } from './errors';
import css from './solution.module.css';

/** Refer to a section's immutable evidence by number. Paths are display data only. */
export function SolutionEvidence({
  target,
  jobId,
  plan,
  number,
  source,
  send,
  t,
}: {
  target: SolutionTarget;
  jobId: string;
  plan?: { revision: number; history?: number };
  number: number;
  source: SourceEvidence;
  send: typeof request;
  t: Translate;
}) {
  const [open, setOpen] = React.useState(false);
  const contentId = React.useId();
  const [body, setBody] = React.useState<string>();
  const [error, fail] = React.useState('');
  const { workspaceId, directory, path, expectedProjectPath } = target;
  React.useEffect(() => {
    if (!open || body !== undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    fail('');
    void send(
      {
        ...(plan
          ? { operation: 'taskPlan' as const, ...plan }
          : { operation: 'solution' as const, id: jobId }),
        workspaceId,
        directory,
        path,
        expectedProjectPath,
        action: 'evidence',
        source: number,
      },
      signal,
    )
      .then((value) => {
        if (typeof value !== 'string') throw Error();
        if (!signal.aborted) setBody(value);
      })
      .catch((e) => {
        if (!signal.aborted) fail(errorText(e, t));
      });
    return () => controller.abort();
  }, [
    plan?.revision,
    plan?.history,
    open,
    body,
    send,
    jobId,
    number,
    workspaceId,
    directory,
    path,
    expectedProjectPath,
    t,
  ]);
  return (
    <div className={css.evidence}>
      <DisclosureTrigger
        expanded={open}
        controls={contentId}
        data-devdoc-tip={source.path}
        onClick={() => setOpen(!open)}
      >
        E{number}　{source.path.split('/').at(-1)} · L{source.start}–{source.end}
      </DisclosureTrigger>
      <div id={contentId} hidden={!open}>
        {open && (
          <>
            <code>{source.path}</code>
            {error ? (
              <div role="alert">{error}</div>
            ) : body === undefined ? (
              <Skeleton layout="document" label={t('loading')} />
            ) : (
              <pre>{body}</pre>
            )}
          </>
        )}
      </div>
    </div>
  );
}
