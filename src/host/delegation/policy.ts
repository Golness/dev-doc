import { isAbsolute } from 'node:path';
import { isDelegationProvider } from '../../shared/delegation';
import { runErrors } from '../../shared/errors/agent';
import type { DelegationCall } from './delegations';
import type { DelegationCatalog } from './providers';
import type { ApprovedCall } from '../execution/runner';
import { validSkill } from '../../shared/prompts';

/** Host-only export allowlist. Local ambient DSH tools and model routes are never forwarded. */
export interface DelegationGrant {
  readonly allowModelSelection?: boolean;
  readonly tools?: readonly string[];
  readonly readers: readonly string[];
  readonly skill?: string;
}

export function permitsSession(grant: DelegationGrant, call: ApprovedCall) {
  const names = (call.readers ?? []).map((reader) => reader.name);
  const all = new Set(names);
  if (all.size !== names.length || !names.every((name) => grant.readers.includes(name)))
    return false;
  for (const tool of call.tools) {
    if (typeof tool === 'string' || !grant.tools?.includes(tool.name) || all.has(tool.name))
      return false;
    all.add(tool.name);
  }
  return (
    (!call.skillSetup || (!!grant.skill && validSkill(grant.skill))) &&
    (call.selection === undefined || grant.allowModelSelection === true) &&
    (!call.skill || (validSkill(call.skill.source.name) && grant.skill === call.skill.source.name))
  );
}

export function validateOutbound(path: string, call: DelegationCall, catalog: DelegationCatalog) {
  if (
    !isAbsolute(path) ||
    path.includes('\0') ||
    !isDelegationProvider(call.provider) ||
    typeof call.prompt !== 'string' ||
    typeof call.label !== 'string' ||
    call.prompt.includes('\0') ||
    call.label.includes('\0') ||
    (call.captureErrors !== undefined && typeof call.captureErrors !== 'boolean') ||
    Object.keys(call).some((key) => !['provider', 'label', 'prompt', 'captureErrors'].includes(key))
  )
    return runErrors.invalidCall;
  return catalog.allows(call.provider) ? undefined : runErrors.policyDenied;
}

/** Only explicitly declared, referenced text fields may cross the external boundary. */
export function allowsFields(
  template: string,
  fields: readonly string[],
  values: Record<string, string>,
) {
  const variables = new Set(Array.from(template.matchAll(/\{(\w+)\}/g), (match) => match[1]));
  const allowed = new Set(fields);
  return (
    allowed.size === fields.length &&
    variables.size === allowed.size &&
    Object.keys(values).length === allowed.size &&
    fields.every(
      (name) =>
        variables.has(name) &&
        Object.hasOwn(values, name) &&
        typeof values[name] === 'string' &&
        !values[name].includes('\0'),
    )
  );
}
