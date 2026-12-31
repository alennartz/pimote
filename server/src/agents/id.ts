import { createHash } from 'node:crypto';

export function agentConversationId(canonicalFolder: string): string {
  return `agent-${createHash('sha256').update(canonicalFolder).digest('hex')}`;
}

export function isAgentConversationId(id: string): boolean {
  return /^agent-[0-9a-f]{64}$/.test(id);
}
