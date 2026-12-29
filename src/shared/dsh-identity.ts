import type { Branded } from '@deepseek-ai/dsh-brand';

// Exact vocabulary of the target DSH 0.4.0-rc.1 public types. Type-only imports retain the
// host brand without adding a Client runtime dependency or branding untrusted wire strings.
export type WorkspaceId = Branded<'WorkspaceId'>;
export type SessionId = Branded<'SessionId'>;
