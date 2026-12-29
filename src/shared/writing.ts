import { object, textValue } from './agentValues';
import { parseProposalEvent } from './agentRun';
import { AppError } from './errors';
import { runErrors } from './errors/agent';
import { validSkill } from './prompts';
import { DOCUMENT_TEXT_BYTES, MAX_WORKSPACE_FIELD_BYTES } from './protocol';
import { isWritingType, type WritingType } from './documentNames';

export const MAX_WRITING_INSTRUCTION_CHARS = 4000;

export function parseWritingEvent(raw: unknown) {
  return parseProposalEvent(raw, parseProposal);
}

export interface WritingInput {
  workspaceId: string;
  docType: WritingType;
  instruction: string;
  content: string;
}
export function parseWriting(input: unknown): WritingInput {
  const { workspaceId, docType, instruction, content } = object(
    input,
    'operation workspaceId docType instruction content',
  );
  if (
    !isWritingType(docType) ||
    typeof content !== 'string' ||
    !content.trim() ||
    content.includes('\0') ||
    new TextEncoder().encode(content).length > DOCUMENT_TEXT_BYTES ||
    typeof instruction !== 'string' ||
    instruction.length > MAX_WRITING_INSTRUCTION_CHARS ||
    instruction.includes('\0')
  )
    throw new AppError(runErrors.invalidCall);
  return {
    workspaceId: textValue(workspaceId, MAX_WORKSPACE_FIELD_BYTES),
    docType,
    instruction,
    content,
  };
}

export function parseProposal(input: unknown) {
  const { content, missingSkill } = object(input, 'content missingSkill');
  if (
    typeof content !== 'string' ||
    !content.trim() ||
    content.includes('\0') ||
    new TextEncoder().encode(content).length > DOCUMENT_TEXT_BYTES ||
    (missingSkill !== null && !validSkill(missingSkill))
  )
    throw new AppError(runErrors.invalidOutput, 502);
  return { content, missingSkill };
}
