import * as React from 'react';
import css from './guide.module.css';

interface Props {
  kind: 'select' | 'search' | 'loading' | 'error';
  title: string;
  message?: string;
  subject?: React.ReactNode;
  children?: React.ReactNode;
}

function Illustration({ kind }: Pick<Props, 'kind'>) {
  const failed = kind === 'error';
  const loading = kind === 'loading';
  return (
    <div aria-hidden="true" className={css.art}>
      <svg
        viewBox="0 0 240 144"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <g strokeWidth="1.5">
          <path d="M46 64h10m-5-5v10m125-32h12m-6-6v12M66 105h6m-3-3v6" />
          <circle cx="65" cy="38" r="2.5" opacity=".55" />
          <circle cx="195" cy="87" r="2" opacity=".55" />
          <rect
            className={css.rearSheet}
            x="81"
            y="29"
            width="68"
            height="88"
            rx="9"
            transform="rotate(-13 115 73)"
          />
          <path
            className={css.sheet}
            d="M100 18h35l20 20v65a9 9 0 0 1-9 9h-46a9 9 0 0 1-9-9V27a9 9 0 0 1 9-9Z"
          />
          <path d="M135 18v13a7 7 0 0 0 7 7h13" fill="currentColor" fillOpacity=".13" />
          <path d="M104 36h15" strokeWidth="4" />
          <path d="M105 55h36m-36 12h29m-29 12h35m-35 12h20" opacity=".48" strokeWidth="3" />
          {loading && (
            <g className={css.sweep}>
              <rect
                x="88"
                y="46"
                width="70"
                height="12"
                rx="3"
                fill="currentColor"
                fillOpacity=".19"
                stroke="none"
              />
              <path d="M86 58h74" strokeWidth="2" />
            </g>
          )}
        </g>
        {kind === 'select' ? (
          <path
            className={css.lens}
            strokeWidth="3"
            d="M134 75l46 20-18 5 12 20-10 6-12-21-12 14Z"
          />
        ) : (
          <g strokeWidth="3">
            {!failed && <path d="m167 111 14 14" strokeWidth="8" />}
            <circle className={css.lens} cx="151" cy="95" r="23" />
            {failed ? (
              <path d="M151 85v12m0 8v.1" strokeWidth="4" />
            ) : (
              <path d="M140 92a12 12 0 0 1 10-9" opacity=".8" />
            )}
          </g>
        )}
      </svg>
    </div>
  );
}

type Layout = 'summary' | 'document' | 'tree' | 'settings' | 'welcome' | 'plan' | 'list';

function SkeletonContent({ layout }: { layout: Layout }) {
  switch (layout) {
    case 'summary':
      return (
        <div className={css.summary}>
          <i />
          <i />
          <i />
        </div>
      );
    case 'plan':
      return (
        <div className={css.plan}>
          <SkeletonContent layout="list" />
          <SkeletonContent layout="document" />
        </div>
      );
    case 'welcome':
      return (
        <div className={css.welcome}>
          <i />
          <i />
          <i />
        </div>
      );
    case 'document':
      return (
        <div className={css.document}>
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
        </div>
      );
    default:
      return (
        <div className={css[layout]}>
          {Array.from({ length: layout === 'settings' ? 4 : 6 }, (_, index) => (
            <div key={index}>
              <i />
              <i />
            </div>
          ))}
        </div>
      );
  }
}

/** Expose one status for the region. Placeholder marks are never controls or sample data. */
export function Skeleton({
  label,
  layout,
  children,
}: {
  label: string;
} & ({ layout: Layout; children?: never } | { layout?: never; children: React.ReactNode })) {
  return (
    <div
      className={css.skeleton}
      role="status"
      aria-label={label}
      aria-busy="true"
      data-skeleton={layout ?? 'rows'}
    >
      <div aria-hidden="true">{layout ? <SkeletonContent layout={layout} /> : children}</div>
    </div>
  );
}

export function StateGuide({ kind, title, message, subject, children }: Props) {
  if (kind === 'loading' && !subject && !message && !children)
    return <Skeleton layout="document" label={title} />;
  return (
    <div className={css.guide}>
      <section className={css.landing} data-kind={kind}>
        <Illustration kind={kind} />
        {subject && <div className={css.subject}>{subject}</div>}
        <div role={kind === 'error' ? 'alert' : 'status'} aria-atomic="true">
          <h2>{title}</h2>
          {message && <p>{message}</p>}
        </div>
        {children && <div className={css.actions}>{children}</div>}
      </section>
    </div>
  );
}
