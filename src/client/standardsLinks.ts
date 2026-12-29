export interface StandardsLocation {
  path: string;
  anchor?: string;
  search?: string;
}

// Links only select files in the current snapshot. Never pass a link to a network or file API.
export function resolveLink(active: string, href: string): StandardsLocation | undefined {
  const [relative, anchor] = href.split('#');
  if (!href || relative.startsWith('/') || /[:\\?]/.test(relative)) return;
  const parts = active.split('/');
  if (relative) {
    parts.pop();
    for (const part of relative.split('/')) {
      if (part === '..') {
        if (!parts.pop()) return;
      } else if (part !== '.') parts.push(part);
    }
  }
  return { path: parts.join('/'), anchor };
}
