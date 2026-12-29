import * as React from 'react';
import { Icon } from './Icon';
import css from './controls.module.css';

export const TextArea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(function TextArea({ className, ...props }, ref) {
  return (
    <textarea {...props} ref={ref} className={`${css.input} ${css.multiline} ${className ?? ''}`} />
  );
});

/** Keep editing semantics on the native input and focus treatment on its single surface. */
export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement> & { endAction?: React.ReactNode }
>(function Input({ className, disabled, endAction, ...props }, ref) {
  return (
    <span className={`${css.inputWrap} ${className ?? ''}`} data-disabled={disabled || undefined}>
      <input {...props} disabled={disabled} ref={ref} className={css.input} />
      {endAction}
    </span>
  );
});

/** Explicit variants keep page-level placement separate from control geometry and material. */
type ButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & {
  tooltip?: string;
  variant?: 'outline' | 'primary' | 'ghost' | 'value' | 'edge';
  size?: 'sm' | 'md' | 'lg';
  tone?: 'neutral' | 'business' | 'warning' | 'danger';
  shape?: 'row' | 'segment' | 'compact' | 'link';
  iconOnly?: boolean;
};

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'outline',
    size = 'md',
    tone = 'neutral',
    shape,
    iconOnly,
    tooltip,
    className,
    type = 'button',
    ...props
  },
  ref,
) {
  return (
    <button
      aria-description={props.disabled ? tooltip : undefined}
      {...props}
      data-devdoc-tip={tooltip}
      ref={ref}
      type={type}
      data-tone={tone}
      className={`${css.button} ${css[variant]} ${size === 'md' ? '' : css[size]} ${shape ? css[shape] : ''} ${iconOnly ? css.icon : ''} ${className ?? ''}`}
    />
  );
});

export function DisclosureTrigger({
  expanded,
  controls,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  expanded: boolean;
  controls: string;
}) {
  return (
    <button
      {...props}
      type="button"
      className={css.disclosure}
      aria-expanded={expanded}
      aria-controls={controls}
    >
      <Icon kind="chevronRight" />
      {children}
    </button>
  );
}

export function DisclosureSummary({
  children,
  ...props
}: React.ComponentPropsWithoutRef<'summary'>) {
  return (
    <summary {...props} className={css.disclosure}>
      <Icon kind="chevronRight" />
      {children}
    </summary>
  );
}

/** Forward only unclaimed row clicks. The native action owns focus, keyboard and disabled state. */
export function activateRow(event: React.MouseEvent<HTMLElement>) {
  const target = event.target;
  const row = event.currentTarget;
  if (
    event.defaultPrevented ||
    !(target instanceof window.Element) ||
    !row.contains(target) ||
    target.closest(
      'button, a, input, select, textarea, label, summary, [contenteditable], [role="button"]',
    )
  )
    return;
  const selection = row.ownerDocument.getSelection();
  if (
    selection &&
    !selection.isCollapsed &&
    selection.rangeCount &&
    selection.getRangeAt(0).intersectsNode(row)
  )
    return;
  const action = row.querySelector<HTMLButtonElement>('button[data-row-action]:enabled');
  action?.focus({ preventScroll: true });
  action?.click();
}

/** Preserve native checkbox semantics while sharing the plugin control material. */
export function Checkbox(
  props: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'className'>,
) {
  return <input {...props} type="checkbox" className={css.checkbox} />;
}
