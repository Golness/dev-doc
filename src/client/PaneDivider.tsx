import * as React from 'react';
/** Pointer capture lets the owner resize without global drag listeners. */
export function PaneDivider({
  width,
  onChange,
  controls,
  label,
  className,
  min,
  max,
  step,
}: {
  width: number;
  onChange: (width: number) => void;
  controls: string;
  label: string;
  className: string;
  min: number;
  max: number;
  step: number;
}) {
  const drag = React.useRef<{ id: number; start: number; width: number } | null>(null);
  function resize(next: number) {
    onChange(Math.max(min, Math.min(max, Math.round(next))));
  }
  return (
    <div
      className={className}
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-controls={controls}
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: event.clientX, width };
      }}
      onPointerMove={(event) => {
        const origin = drag.current;
        if (origin?.id === event.pointerId) resize(origin.width + event.clientX - origin.start);
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        switch (event.key) {
          case 'ArrowLeft':
            resize(width - step);
            break;
          case 'ArrowRight':
            resize(width + step);
            break;
          case 'Home':
            resize(min);
            break;
          case 'End':
            resize(max);
            break;
          default:
            return;
        }
        event.preventDefault();
      }}
    />
  );
}
