import { AppError } from '../shared/errors';
import { documents } from './execution/resources';
import { isolatedAccess } from './execution/access';
import { randomUUID } from 'node:crypto';
import { agentErrors, runErrors } from '../shared/errors/agent';
import { promptCatalog } from '../shared/prompts';
import { parseProposal, type WritingInput } from '../shared/writing';
import { runPrompt, type PromptContext } from './execution/prompt';

/** An interactive draft transformation. Only writeFile may commit an owner's reviewed text. */
export async function optimizeWriting(context: PromptContext, input: WritingInput) {
  if (input.workspaceId !== context.workspace.id) throw new AppError(agentErrors.scope, 403);
  const path = 'draft/' + randomUUID() + '/' + input.docType + '.md';
  const draft = documents(new Map([[path, input.content]]));
  const result = await runPrompt(
    { ...context, access: isolatedAccess },
    'writing',
    'DevDoc · 文档优化',
    {
      docTypeName: input.docType === 'design' ? 'technical design' : 'requirements document',
      instruction: input.instruction.trim() || promptCatalog.writing.defaultInstruction,
      path,
    },
    undefined,
    [draft.reader],
  );
  if (!draft.complete()) throw new AppError(runErrors.invalidOutput, 502);
  return parseProposal(result);
}
