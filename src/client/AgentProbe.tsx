/** The plugin owns the stream across workspace changes and panel unmounts. */
import { agentErrors, runErrors } from '../shared/errors/agent';
import { transportErrors } from '../shared/errors/transport';
import { DefaultsContext } from './DefaultsContext';
import * as React from 'react';
import { ActionBar } from './ActionBar';
import { CopyButton } from './CopyButton';
import { Button, DisclosureSummary } from './Controls';
import { FieldHelp } from './FieldHelp';
import type { Api } from './api';
import type { Translate } from './locale';
import {
  PROBE_EXPECTED_REPLY,
  type ProbeInput,
  type DelegationProbeInput,
} from '../shared/agentProbe';
import { type ProbeState, ProbeContext, probeKey, type ProbeProps } from './probes';
import css from './settings.module.css';

const emptyProbe: NonNullable<ProbeProps['useProbe']> = (select) => select({});

function message(state: ProbeState, t: Translate, external: boolean) {
  if (state.phase === 'completed' && state.reply !== PROBE_EXPECTED_REPLY)
    return t('probeMismatch', { expected: PROBE_EXPECTED_REPLY });
  if (
    external &&
    (state.phase === 'starting' || state.phase === 'executing' || state.phase === 'completed')
  )
    return t('delegation_' + state.phase);
  if (state.phase !== 'failed') return t('probe_' + state.phase);
  if (external && state.code === agentErrors.unavailable)
    return t(agentErrors.delegationUnavailable);
  switch (state.code) {
    case agentErrors.delegationUnavailable:
    case agentErrors.unavailable:
    case agentErrors.scope:
    case runErrors.policyDenied:
    case runErrors.outputLimit:
    case runErrors.modelFailed:
    case runErrors.reasoningLoop:
    case runErrors.backendAborted:
    case runErrors.maxTokens:
    case runErrors.refused:
    case runErrors.providerChanged:
    case runErrors.permissionDenied:
    case agentErrors.catalogUnavailable:
    case agentErrors.modelUnavailable:
    case agentErrors.testUnavailable:
    case agentErrors.testParent:
    case agentErrors.testCleanup:
    case agentErrors.testStream:
    case agentErrors.testStopped:
      return t(state.code);
    case runErrors.startTimeout:
    case runErrors.executionTimeout:
      return t(external ? 'delegationTimeout' : 'probeTimeout');
    case agentErrors.testBusy:
      return t('probeOtherRunning');
    case runErrors.busy:
    case transportErrors.workerBusy:
      return t('probeBusy');
    case runErrors.emptyResult:
      return t(external ? 'delegationEmpty' : 'probeEmpty');
    case runErrors.startFailed:
    case runErrors.startTemporary:
      return t(external ? 'delegationStartFailed' : 'probeStartFailed');
    default:
      return t(external ? 'delegationFailed' : 'probeFailed', { code: state.code });
  }
}

type ProbePropsForView = {
  api: Api;
  t: Translate;
  disabled: boolean;
} & (
  | { mode?: 'subagent'; input?: ProbeInput }
  | { mode: 'delegation'; workspaceId: string; input?: DelegationProbeInput }
);

export function AgentProbe(props: ProbePropsForView) {
  const { api, input, t, disabled, mode = 'subagent' } = props;
  const external = props.mode === 'delegation';
  const workspaceId = external ? props.workspaceId : input?.workspaceId;
  const label = t(external ? 'delegationTest' : 'probeLabel');
  const { probeTickMs } = React.useContext(DefaultsContext).ui;
  const help = React.useId();
  const { probes, useProbe = emptyProbe } = React.useContext(ProbeContext);
  const results = useProbe((value) => value);
  const snapshot = results[mode];
  const busy = results.subagent?.running || results.delegation?.running;
  const key = input && probeKey(input);
  const otherSelection =
    snapshot?.running && snapshot.workspaceId === workspaceId && snapshot.key !== key;
  const current = snapshot?.key === key || otherSelection ? snapshot : undefined;
  const state = current?.state;
  const testing = current?.running;
  const started = testing ? current.started : undefined;
  const [elapsed, setElapsed] = React.useState(0);
  React.useEffect(() => {
    if (started === undefined) return;
    const tick = () => setElapsed(Math.round(performance.now() - started));
    tick();
    const timer = setInterval(tick, probeTickMs);
    return () => clearInterval(timer);
  }, [started, probeTickMs]);
  return (
    <div className={css.field}>
      <div className={css.title}>
        {label}
        <FieldHelp
          id={help}
          label={t('settingHelp', { field: label })}
          text={t(external ? 'delegationTestHint' : 'probeHint')}
        />
      </div>
      <div className={css.probe}>
        <div className={css.probeAction}>
          <ActionBar placement="row">
            {testing ? (
              <Button variant="outline" tone="warning" onClick={() => probes?.stop(current.key)}>
                {t('probeStop')}
              </Button>
            ) : (
              <Button
                variant="outline"
                tone="neutral"
                disabled={disabled || !input || !probes || busy}
                onClick={() => {
                  if (input) void probes?.start(api, input);
                }}
              >
                {t(external ? 'delegationRun' : 'probeRun')}
              </Button>
            )}
          </ActionBar>
          {state && (
            <span className={css.probeTime}>
              {t('probeTime', {
                time: ((testing ? elapsed : state.elapsedMs) / 1000).toFixed(2),
              })}
            </span>
          )}
        </div>
        {busy && !testing && <span role="status">{t('probeOtherRunning')}</span>}
        {state && (
          <div
            role={state.phase === 'failed' ? 'alert' : 'status'}
            className={css.probeResult}
            data-phase={state.phase}
          >
            <span>{message(state, t, external)}</span>
            {otherSelection && <pre>{snapshot.label}</pre>}
            {state.phase === 'completed' && <pre>{state.reply}</pre>}
            {state.phase === 'failed' && state.detail && (
              <details>
                <DisclosureSummary>{t('agentDetails')}</DisclosureSummary>
                <pre>{state.detail}</pre>
              </details>
            )}
            {(state.phase === 'completed' || state.phase === 'failed') && (
              <CopyButton
                t={t}
                label={t('probeCopy')}
                value={
                  state.phase === 'completed'
                    ? state.reply
                    : [message(state, t, external), state.detail].filter(Boolean).join('\n')
                }
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
