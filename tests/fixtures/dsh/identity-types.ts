// Extracted type vocabulary from DSH 0.3.0-rc.2, commit
// 3c8592f5417a5cb74e52832ac656260f3a3b58ee:
// packages/workspace/workspace/src/types.ts and packages/core/session/src/types.ts.
// MIT, Copyright (c) 2026 DeepSeek. See ../dsh-theme/LICENSE.
import type { Branded } from '@deepseek-ai/dsh-brand';

export type WorkspaceId = Branded<'WorkspaceId'>;
export type SessionId = Branded<'SessionId'>;
