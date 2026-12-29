import type { documentSorts } from '../shared/documentNames';

/** View preferences only. All text and baselines belong to DocumentDrafts. */
export interface FileViewMemory {
  active?: string;
  query?: string;
  ext?: string;
  type?: string;
  sort?: (typeof documentSorts)[number];
  width?: number;
  collapsed?: boolean;
  treeScroll?: { all: number; filtered: number };
  detailed?: boolean;
  expanded?: Set<string>;
  positions?: Map<string, number>;
  retained?: string[];
}
