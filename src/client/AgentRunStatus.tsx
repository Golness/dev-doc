import * as React from 'react';
import { Button, DisclosureTrigger } from './Controls';
import type { AgentRun } from './runSnapshot';
import type { Translate } from './locale';
import css from './agent-status.module.css';

/** The clock measures waiting time only. All model activity comes from the child stream. */
export function AgentRunStatus({
  run,
  embedded = false,
  compact = false,
  labels,
  note,
  stop,
  t,
}: {
  run: AgentRun;
  embedded?: boolean;
  compact?: boolean;
  labels: { preparing: string; generating: string; idle: string; idleHelp: string; stop: string };
  note?: { label: string; text: string };
  stop: () => void;
  t: Translate;
}) {
  const [now, setNow] = React.useState(Date.now);
  const [details, setDetails] = React.useState(false);
  const [notes, setNotes] = React.useState(false);
  const id = React.useId();
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const secondsSince = (time: number) => Math.max(0, Math.floor((now - time) / 1000));
  const elapsed = secondsSince(run.startedAt);
  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  const duration = t('agentElapsed', { minutes, seconds });
  const idle = secondsSince(run.lastActivityAt ?? run.startedAt);
  const { phase = 'preparing', reasoning = 0, output = 0 } = run.activity ?? {};
  const stalled = idle >= 120;
  const stage =
    phase === 'preparing' || phase === 'generating' ? labels[phase] : t('agentStage_' + phase);
  const Container = embedded ? 'div' : 'footer';
  return (
    <Container className={embedded ? css.embedded : css.status}>
      <div className={css.progressSummary}>
        <div className={css.progressStage}>
          <span role="status">{stalled ? labels.idle : stage}</span>
          {!stalled && (phase === 'thinking' || phase === 'generating') && (
            <span>
              {t('agentCharacters', { count: phase === 'thinking' ? reasoning : output })}
            </span>
          )}
        </div>
        <span role="timer" data-devdoc-tip={duration} aria-label={duration}>
          {embedded
            ? [minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':')
            : duration}
        </span>
        <div className={css.progressActions}>
          {!compact && (
            <DisclosureTrigger
              expanded={details}
              controls={id}
              onClick={() => setDetails(!details)}
            >
              {t('agentDetails')}
            </DisclosureTrigger>
          )}
          {note && (
            <DisclosureTrigger
              expanded={notes}
              controls={id + '-notes'}
              onClick={() => setNotes(!notes)}
            >
              {note.label}
            </DisclosureTrigger>
          )}
          <Button size="sm" tone="warning" onClick={stop}>
            {labels.stop}
          </Button>
        </div>
      </div>
      {compact && stalled && <small>{labels.idleHelp}</small>}
      {!compact && (
        <div className={css.progressBody} hidden={!details && !(note && notes)}>
          <div id={id} hidden={!details}>
            <dl>
              <div>
                <dt>{t('agentActivity')}</dt>
                <dd>
                  {run.lastActivityAt === undefined
                    ? t('agentPending')
                    : t('agentLast', { seconds: idle })}
                </dd>
              </div>
              <div>
                <dt>{t('agentResponse')}</dt>
                <dd>{t('agentCounts', { output, reasoning })}</dd>
              </div>
            </dl>
            {stalled && <p>{labels.idleHelp}</p>}
          </div>
          {note && (
            <div id={id + '-notes'} hidden={!notes}>
              <strong>{note.label}</strong>
              <p>{note.text}</p>
            </div>
          )}
        </div>
      )}
    </Container>
  );
}
