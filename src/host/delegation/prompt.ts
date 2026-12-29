import { renderTemplate } from '../../shared/prompts';
import { AppError } from '../../shared/errors';
import { runErrors } from '../../shared/errors/agent';
import { PROBE_PROMPT } from '../execution/probeText';
import { supportsRequirements, type DelegationRequirement } from './capabilities';
import { allowsFields } from './policy';

/** Static Host policy. The browser cannot supply templates, variables or capabilities. */
export interface DelegationTemplate<K extends string> {
  label: string;
  template: string;
  outboundFields: readonly K[];
  requires: readonly DelegationRequirement[];
  captureErrors?: boolean;
}

export const diagnosticPrompt: DelegationTemplate<never> = {
  label: 'DevDoc · External agent test',
  template: PROBE_PROMPT,
  outboundFields: [],
  requires: ['text', 'workspaceCwd'],
  captureErrors: true,
};

export function prepareDelegationPrompt<K extends string>(
  policy: DelegationTemplate<K>,
  values: Record<K, string>,
  scoped = false,
) {
  if (
    Object.keys(policy).some(
      (key) => !['label', 'template', 'outboundFields', 'requires', 'captureErrors'].includes(key),
    ) ||
    !supportsRequirements(policy.requires, scoped, scoped) ||
    !allowsFields(policy.template, policy.outboundFields, values)
  )
    return { ok: false as const, code: runErrors.policyDenied };
  try {
    const prompt = renderTemplate(policy.template, values);
    return {
      ok: true as const,
      call: { label: policy.label, prompt, captureErrors: policy.captureErrors },
    };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { ok: false as const, code: runErrors.invalidCall };
  }
}
