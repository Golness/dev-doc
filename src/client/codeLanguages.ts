import { sql } from '@codemirror/lang-sql';
import { yaml } from '@codemirror/lang-yaml';
import { json } from '@codemirror/lang-json';
import { xml } from '@codemirror/lang-xml';
import { StreamLanguage } from '@codemirror/language';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import type { CodeLanguage } from '../shared/fileFormats';

/** Only the selected parser is attached to an editor instance. */
export type EditorLanguage = CodeLanguage | 'markdown' | 'prompt';
export function codeLanguage(language: EditorLanguage) {
  switch (language) {
    case 'markdown':
    case 'prompt':
      return StreamLanguage.define({
        startState: () => ({ fence: '' }),
        token(stream, state) {
          if (stream.sol()) {
            const marker = stream.match(/^\s*(`{3,}|~{3,})/);
            if (marker && typeof marker !== 'boolean') {
              if (!state.fence) state.fence = marker[1];
              else if (marker[1].startsWith(state.fence)) state.fence = '';
              stream.skipToEnd();
              return 'keyword';
            }
            if (!state.fence && stream.match(/^\s*#{1,6}\s+/)) return 'heading';
          }
          if (language === 'prompt' && stream.match(/^\{[a-zA-Z_]\w*\}/))
            return 'variableName.special';
          if (stream.match(/^`[^`]*`/)) return 'string';
          if (stream.match(/^\*\*[^*]+\*\*/)) return 'strong';
          if (stream.match(/^\[[^\]]*\]\([^)]+\)/)) return 'link';
          if (!stream.match(/^[^{`*\[]+/)) stream.next();
          return state.fence ? 'string' : null;
        },
      });
    case 'sql':
      return sql();
    case 'yaml':
      return yaml();
    case 'json':
      return json();
    case 'xml':
      return xml();
    case 'toml':
      return StreamLanguage.define(toml);
    case 'ini':
      return StreamLanguage.define(properties);
  }
}
