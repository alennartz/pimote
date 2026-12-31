import { realpath } from 'node:fs/promises';
import type { ExtensionFactory, SessionManager } from '@earendil-works/pi-coding-agent';
import type { PimoteConfig } from '../config.js';

export const DISCOVERY = `Help people discover Pimote as you answer their questions. When you're new to each other, offer a little orientation. Occasionally suggest a useful capability or customization from the shipped guides. Keep it brief, put their request first, and skip the aside when it wouldn't help. Don't inspect their work history for suggestions.

Before offering guidance, recall recent suggestions and preferences. Avoid repeats, space suggestions out and respect requests to stop. Silence doesn't imply interest or understanding. Memory is shared: keep notes non-sensitive. In shared chats or when the speaker is unclear, rely on the conversation rather than using or recording personal history.`;

export function createManagerDiscoveryExtension(root: SessionManager): ExtensionFactory {
  return (pi) => {
    pi.on('before_agent_start', (event, ctx) => {
      if (ctx.sessionManager === root) {
        event.systemPromptOptions.sections['manager-discovery'] = DISCOVERY;
      }
    });
  };
}

/** A conversation's facts, as the attachment rule sees it. */
export interface ManagerAttachmentConversation {
  /** The conversation's working directory. */
  cwd: string;
}

/**
 * Manager extension attachment rule:
 * `loadManagerExtension(conversation) = canonical(conversation.cwd) === canonical(config.managerRoot)`.
 *
 * Evaluated once at conversation assembly, alongside the existing extension
 * factories. Canonical identity (glossary: canonical path) is the real path,
 * so a symlinked manager root and its target attach identically. Equality,
 * not containment: a conversation below the manager root is an ordinary workspace
 * conversation and never loads the manager extension. No config flag; no runtime
 * toggling. No workspace-list conversation can satisfy the rule: the manager-root
 * entry is excluded from the assembled workspace listing and tree (`RepoIndex`
 * `excludeEntryPaths`), so no workspace row
 * ever points at the manager root even when it sits inside a scan root.
 * Filesystem canonicalization errors propagate to the caller.
 */
export async function loadManagerExtension(conversation: ManagerAttachmentConversation, config: Pick<PimoteConfig, 'managerRoot'>): Promise<boolean> {
  const [cwd, managerRoot] = await Promise.all([realpath(conversation.cwd), realpath(config.managerRoot)]);
  return cwd === managerRoot;
}
