import * as React from 'react';
import artwork from '../../dev-doc-logo.svg';

const source = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(artwork)}`;

/** Use the packaged brand artwork at every plugin entry point. */
export function BrandIcon({ size = 20 }: { size?: number }) {
  return <img src={source} alt="" width={size} height={size} aria-hidden="true" />;
}
