import * as React from 'react';
import { parseRulePage } from '../shared/applicableRules';
import { ruleIndex, ruleState } from '../shared/ruleCatalog';
import type { SolutionTarget } from '../shared/solution';
import type { request } from './api';
import { errorText } from './errors';
import type { Translate } from './locale';
import { MarkdownEditor } from './MarkdownEditor';
import { ReadStateGuide } from './ReadStateGuide';
import { usePreviewTheme } from './usePreviewTheme';
import css from './solution.module.css';

// A candidate records IDs, not historical rule text. Resolve the selected ID on demand.
export function SolutionRule({
  code,
  target,
  send,
  t,
}: {
  code: string;
  target: SolutionTarget;
  send: typeof request;
  t: Translate;
}) {
  const { root, dark } = usePreviewTheme();
  const [retry, reload] = React.useReducer((v: number) => v + 1, 0);
  const [result, setResult] = React.useState<
    | {
        title: string;
        body: string;
        path: string;
        retired: boolean;
      }
    | string
  >();
  const { workspaceId, directory, path, expectedProjectPath } = target;
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    void send(
      {
        operation: 'applicableRules',
        action: 'inspect',
        codes: [code],
        workspaceId,
        directory,
        path,
        expectedProjectPath,
      },
      signal,
    )
      .then((raw) => {
        if (signal.aborted) return;
        const { snapshot } = parseRulePage(raw);
        const rule = snapshot && ruleIndex(snapshot.files).get(code);
        const status = ruleState(code, snapshot?.catalog);
        if (!rule || status === 'pending') {
          setResult(t(status === 'invalid' ? 'rulesMissing' : 'rulesUnknown'));
        } else {
          setResult({ ...rule, retired: status === 'invalid' });
        }
      })
      .catch((error) => {
        if (!signal.aborted) setResult(errorText(error, t));
      });
    return () => controller.abort();
  }, [code, workspaceId, directory, path, expectedProjectPath, send, t, retry]);
  return (
    <div ref={root} className={css.ruleContent}>
      {result === undefined ? (
        <ReadStateGuide t={t} />
      ) : typeof result === 'string' ? (
        <ReadStateGuide t={t} error={result} onRetry={reload} />
      ) : (
        <>
          <div className={css.ruleHeading}>
            <strong>{result.title}</strong>
            <span className={css.info}>
              {t('solutionRuleSource')} · {result.path}
            </span>
            {result.retired && <span role="status">{t('rulesRetired')}</span>}
          </div>
          <MarkdownEditor key={code} editable={false} text={result.body} dark={dark} t={t} />
        </>
      )}
    </div>
  );
}
