import { promptCatalog, type PromptId, type PromptValues } from '../../shared/prompts';
import { runErrors } from '../../shared/errors/agent';
import { PromptFailure } from './prompt';

type Reference = 'path' | 'documents' | 'index' | 'references';
export type PromptInputs<K extends PromptId> = Omit<PromptValues<K>, Reference> & {
  [P in Extract<keyof PromptValues<K>, Reference>]?: P extends 'documents'
    ? readonly string[]
    : string;
};

function deny(): never {
  throw new PromptFailure(runErrors.policyDenied);
}

function uri(value: string) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && URL.canParse(value);
}

function reference(value: unknown, snapshot: boolean): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\0-\x1f]/.test(value))
    return false;
  if (uri(value)) return true;
  // A direct reference is interpreted by the backend. Snapshot keys stay workspace-relative.
  // A Trace snapshot has a Worker-owned virtual directory, never a local drive.
  const path = snapshot
    ? value.replace(/(^|\/)trace:([0-9a-f]{64})\//, '$1trace-$2/')
    : value.replaceAll('\\', '/').replace(/^(?:[A-Za-z]:)?\/{1,2}/, '');
  return (
    !/[\\:*?"<>|]/.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..' && part.trim() === part)
  );
}

/** Bind only the selected template's references. URI ownership and versions belong to the caller. */
export function bindReferences<K extends PromptId>(
  id: K,
  inputs: PromptInputs<K>,
  paths: readonly string[] | undefined,
  template: string,
  includeIndex = false,
) {
  const names: readonly string[] = promptCatalog[id].variables;
  const uses = (key: string) => template.includes('{' + key + '}');
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(inputs)) {
    if (!names.includes(key)) deny();
    if (key === 'documents') {
      if (
        paths ||
        !Array.isArray(value) ||
        !value.length ||
        !value.every((p) => reference(p, false))
      )
        deny();
      if (uses(key)) values[key] = JSON.stringify(value);
    } else {
      if (typeof value !== 'string') deny();
      if (key === 'path' && (paths || !reference(value, false))) deny();
      if (key === 'index' || key === 'references') {
        if (!reference(value, false) || (paths && !paths.includes(value))) deny();
      }
      if (uses(key)) values[key] = value;
    }
  }
  if (paths) {
    if (!paths.every((path) => reference(path, true))) deny();
    const indexKey = names.find((key) => (key === 'index' || key === 'references') && uses(key));
    if (indexKey && !values[indexKey]) {
      const candidates = paths.filter(uri);
      if (candidates.length !== 1) deny();
      values[indexKey] = candidates[0];
    }
    const files = indexKey ? paths.filter((path) => path !== values[indexKey]) : paths;
    if (names.includes('path') && uses('path')) {
      if (files.length !== 1) deny();
      values.path = files[0];
    }
    if (names.includes('documents') && uses('documents')) {
      if (!files.length) deny();
      values.documents = JSON.stringify(includeIndex ? paths : files);
    }
  }
  if (names.some((key) => uses(key) && !Object.hasOwn(values, key))) deny();
  return values;
}
