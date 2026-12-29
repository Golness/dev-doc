import { PROBE_EXPECTED_REPLY, PROBE_REPLY_PREVIEW_CHARS } from '../../shared/agentProbe';

export const PROBE_PROMPT = `Reply with exactly ${PROBE_EXPECTED_REPLY}. Do not use tools or include any other content.`;

export function probeReply(candidate: string) {
  const text = candidate.trim();
  return text.length > PROBE_REPLY_PREVIEW_CHARS
    ? text.slice(0, PROBE_REPLY_PREVIEW_CHARS - 1) + '…'
    : text;
}
