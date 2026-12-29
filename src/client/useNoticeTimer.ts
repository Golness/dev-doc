import * as React from 'react';

/** Pause while the user reads the message. A new event gets its own deadline. */
export function useNoticeTimer(
  event: object | string | null,
  duration: number,
  dismiss: () => void,
) {
  const [hover, setHover] = React.useState(false);
  const [focus, setFocus] = React.useState(false);
  const budget = React.useRef(duration);
  const close = React.useRef(dismiss);
  close.current = dismiss;
  React.useEffect(() => {
    budget.current = duration;
    if (!event) {
      setHover(false);
      setFocus(false);
    }
  }, [event, duration]);
  React.useEffect(() => {
    if (!event || !duration || hover || focus) return;
    const start = performance.now();
    const timer = window.setTimeout(() => close.current(), budget.current);
    return () => {
      window.clearTimeout(timer);
      budget.current = Math.max(0, budget.current - performance.now() + start);
    };
  }, [duration, event, hover, focus]);
  return {
    onPointerEnter: () => setHover(true),
    onPointerLeave: () => setHover(false),
    onFocus: () => setFocus(true),
    onBlur: (event: React.FocusEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
    },
  };
}
