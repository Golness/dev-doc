/** Source navigation and task planning share ATX heading boundaries outside code fences. */
export function headingLevels(lines: string[]) {
  let fence = '';
  return lines.map((line) => {
    const mark = /^\s{0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence)) fence = '';
      return 0;
    }
    return fence ? 0 : (/^(#{1,6})\s+\S/.exec(line)?.[1].length ?? 0);
  });
}
