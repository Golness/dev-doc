import * as React from 'react';
import { ActionBar } from './ActionBar';
import { Modal } from './Modal';
import css from './delivery.module.css';

export function StageSurface({
  confirm,
  ...props
}: React.ComponentProps<typeof Modal> & { confirm: boolean }) {
  if (confirm) return <Modal {...props} />;
  return (
    <section className={css.surface} aria-label={props.title} aria-busy={props.busy}>
      <h3>{props.title}</h3>
      <div className={css.body}>{props.children}</div>
      <ActionBar placement="page">{props.footer}</ActionBar>
    </section>
  );
}
