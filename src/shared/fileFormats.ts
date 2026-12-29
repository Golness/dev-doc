/** Keep language selection and editable formats together; Rust checks the same format fixtures. */
export type CodeLanguage = 'sql' | 'yaml' | 'json' | 'toml' | 'ini' | 'xml';

const languages: Readonly<Record<string, CodeLanguage>> = {
  sql: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  json: 'json',
  toml: 'toml',
  ini: 'ini',
  xml: 'xml',
};

export function fileFormat(path: string) {
  const filename = path.split('/').at(-1) ?? '';
  const dot = filename.lastIndexOf('.');
  const extension = dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
  const language = Object.hasOwn(languages, extension) ? languages[extension] : undefined;
  const markdown = extension === 'md' || extension === 'markdown';
  const plainText = extension === 'txt' || extension === 'text';
  return {
    extension,
    language,
    markdown,
    plainText,
    editable: !!language || markdown || plainText,
  };
}
