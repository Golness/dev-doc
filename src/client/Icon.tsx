import * as React from 'react';

/** Shared vectors keep icon geometry independent of text fonts and button size. */
export function Icon({
  kind = 'document',
  size = kind === 'back' || kind === 'chevronLeft' || kind === 'chevronRight' ? 16 : 20,
}: {
  kind?:
    | 'overview'
    | 'filter'
    | 'image'
    | 'more'
    | 'bug'
    | 'branch'
    | 'calendar'
    | 'folder'
    | 'pin'
    | 'close'
    | 'expand'
    | 'list'
    | 'check'
    | 'code'
    | 'arrowDown'
    | 'settings'
    | 'document'
    | 'standards'
    | 'requirement'
    | 'writing'
    | 'open'
    | 'download'
    | 'refresh'
    | 'save'
    | 'copy'
    | 'locate'
    | 'plus'
    | 'back'
    | 'chevronLeft'
    | 'chevronRight';
  size?: 14 | 16 | 18 | 20;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox={
        kind === 'locate' || kind === 'back' || kind === 'chevronLeft' || kind === 'chevronRight'
          ? '0 0 16 16'
          : '0 0 24 24'
      }
      fill="none"
      stroke="currentColor"
      strokeWidth={
        kind === 'locate' || kind === 'back' || kind === 'chevronLeft' || kind === 'chevronRight'
          ? 1
          : 1.6
      }
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === 'overview' ? (
        <>
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </>
      ) : kind === 'filter' ? (
        <>
          <path d="M3 6h5m4 0h9M3 12h12m4 0h2M3 18h2m4 0h12" />
          <circle cx="10" cy="6" r="2" />
          <circle cx="17" cy="12" r="2" />
          <circle cx="7" cy="18" r="2" />
        </>
      ) : kind === 'image' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="9" cy="10" r="2" />
          <path d="m5 18 4-4 3 2 4-5 5 6" />
        </>
      ) : kind === 'more' ? (
        <g fill="currentColor" stroke="none">
          <circle cx="5" cy="12" r="1.7" />
          <circle cx="12" cy="12" r="1.7" />
          <circle cx="19" cy="12" r="1.7" />
        </g>
      ) : kind === 'folder' ? (
        <path d="M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18" />
      ) : kind === 'bug' ? (
        <>
          <rect x="6" y="7" width="12" height="14" rx="6" />
          <path d="M9 7V5a3 3 0 0 1 6 0v2M8 2l2 2m6-2-2 2M6 11H4L2 9m4 6H2m5 3H4l-2 2m16-9h2l2-2m-4 6h4m-5 3h3l2 2M12 13v8" />
        </>
      ) : kind === 'branch' ? (
        <>
          <circle cx="6" cy="18" r="2.5" />
          <circle cx="18" cy="5" r="2.5" />
          <path d="M6 3v12m2 1c6 0 10-3 10-8" />
        </>
      ) : kind === 'calendar' ? (
        <>
          <rect x="3" y="5" width="18" height="16" rx="3" />
          <path d="M7 3v4m10-4v4M3 10h18M8 14h.1M12 14h.1M8 17h.1" />
        </>
      ) : kind === 'close' ? (
        <path d="m5 5 14 14M19 5 5 19" />
      ) : kind === 'pin' ? (
        <path d="M14 3l7 7-4 1-4 5v3l-8-8h3l5-4zM3 21l6-6" />
      ) : kind === 'list' ? (
        <path d="M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11" />
      ) : kind === 'check' ? (
        <path d="m4 12 5 5L20 6" />
      ) : kind === 'expand' ? (
        <path d="M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6" />
      ) : kind === 'arrowDown' ? (
        <path d="m6 9 6 6 6-6" />
      ) : kind === 'code' ? (
        <path d="m7 7-5 5 5 5m10-10 5 5-5 5m-3-14-4 18" />
      ) : kind === 'settings' ? (
        <>
          <path d="m9 3-.6 2.2-2 .9-2-.6-2 3.5 1.5 1.6v2.8L2.4 15l2 3.5 2-.6 2 .9L9 21h4l.6-2.2 2-.9 2 .6 2-3.5-1.5-1.6v-2.8l1.5-1.6-2-3.5-2 .6-2-.9L13 3Z" />
          <circle cx="11" cy="12" r="3" />
        </>
      ) : kind === 'standards' ? (
        <path d="M12 6C9 4 6 3 2 4v15c4-1 7 0 10 2 3-2 6-3 10-2V4c-4-1-7 0-10 2Zm0 0v15" />
      ) : kind === 'requirement' ? (
        <path d="M9 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3M9 3h6v4H9zM8 12h8M8 16h5" />
      ) : kind === 'writing' ? (
        <path d="m16 3 5 5L8 21H3v-5ZM13 6l5 5" />
      ) : kind === 'download' ? (
        <path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
      ) : kind === 'save' ? (
        <path d="M4 3h12l5 5v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM8 3v6h8V3M7 21v-8h10v8" />
      ) : kind === 'copy' ? (
        <>
          <rect x="8" y="8" width="13" height="13" rx="2" />
          <path d="M5 16a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2" />
        </>
      ) : kind === 'plus' ? (
        <path d="M12 3v18M3 12h18" />
      ) : kind === 'back' || kind === 'chevronLeft' ? (
        <path d="M10 4L6.70711 7.29289C6.31658 7.68342 6.31658 8.31658 6.70711 8.70711L10 12" />
      ) : kind === 'chevronRight' ? (
        <path d="M6 4L9.29289 7.29289C9.68342 7.68342 9.68342 8.31658 9.29289 8.70711L6 12" />
      ) : kind === 'locate' ? (
        <>
          <path d="M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5" />
          <path d="M11.5 8C11.5001 8.69227 11.2948 9.36901 10.9102 9.94463C10.5257 10.5202 9.97901 10.9689 9.33944 11.2338C8.69986 11.4987 7.99609 11.5681 7.31712 11.433C6.63816 11.2979 6.01449 10.9645 5.52501 10.475C5.03548 9.98552 4.70209 9.36185 4.56702 8.68289C4.43195 8.00392 4.50127 7.30015 4.76619 6.66057C5.03112 6.021 5.47976 5.47436 6.05538 5.08978C6.631 4.70519 7.30774 4.49995 8.00001 4.5" />
          <path d="M8.00024 7.99976L11.2 4.80005" />
          <path d="M12.4719 5.62245C12.4246 5.66972 12.3569 5.69025 12.2913 5.67715L10.7814 5.37555C10.7022 5.35972 10.6402 5.29781 10.6244 5.2186L10.3228 3.70866C10.3097 3.6431 10.3302 3.57533 10.3775 3.52806L12.1826 1.723C12.2863 1.61929 12.4627 1.65879 12.5122 1.79684L12.9271 2.95225C12.9472 3.00847 12.9915 3.05272 13.0477 3.07291L14.2031 3.48774C14.3412 3.5373 14.3807 3.71368 14.277 3.81739L12.4719 5.62245Z" />
        </>
      ) : kind === 'document' ? (
        <>
          <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
          <path d="M14 3v6h6M8 13h8M8 17h5" />
        </>
      ) : kind === 'open' ? (
        <>
          <path d="M8 5H5v14h14v-3M12 4h8v8M20 4 10 14" />
        </>
      ) : kind === 'refresh' ? (
        <path strokeWidth="1.9" d="M21 3v6h-6M21 9l-3.1-3.1A8.5 8.5 0 1 0 20.3 14" />
      ) : null}
    </svg>
  );
}
