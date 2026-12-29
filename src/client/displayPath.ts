/** Format display and clipboard text only. The Worker resolves actual paths. */
export function displayPath(root: string, ...parts: Array<string | undefined>) {
  const relative = parts.filter((part) => part && part !== '.').join('/');
  const full = relative ? [root.replace(/[\\/]+$/, ''), relative].filter(Boolean).join('/') : root;
  return root.includes('\\') ? full.replaceAll('/', '\\') : full;
}
