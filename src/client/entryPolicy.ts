export type EntryIntent = {
  kind: 'entryCreateFile' | 'entryCreateFolder' | 'entryRename' | 'entryDelete';
  path: string;
  folder: boolean;
};
export function protectedEntry(path: string) {
  return path
    .split('/')
    .some(
      (name) =>
        invalidEntryName(name) ||
        /^(?:assets|attachments|评论\.md|附件清单\.md|云效原始数据\.json)$|(?:^|-)(?:技术方案|需求文档)\.md$|适用规范\.md$/i.test(
          name,
        ),
    );
}

// Mirror rejection of reserved ordinary paths. Only the Worker can authorize an edit.
function invalidEntryName(name: string) {
  const stem = name.split('.')[0].trimEnd();
  return (
    !name ||
    name.trim() !== name ||
    new TextEncoder().encode(name).length > 240 ||
    /^[.]|[<>:"/\\|?*~\p{Cc}]|[.]$/u.test(name) ||
    /^(?:con|aux|nul|prn|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i.test(stem)
  );
}
