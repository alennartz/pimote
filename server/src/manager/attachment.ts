import { realpath } from 'node:fs/promises';
import type { ExtensionFactory, SessionManager } from '@earendil-works/pi-coding-agent';
import type { PimoteConfig } from '../config.js';

const DISCOVERY = `Help people discover Pimote as you answer their questions. When you're new to each other, offer a little orientation. Occasionally suggest a useful capability or customization from the shipped guides. Keep it brief, put their request first, and skip the aside when it wouldn't help. Don't inspect their work history for suggestions.

Before offering guidance, consult memory.md for recent suggestions and preferences. Note when you offered guidance, what you covered and any reaction. Avoid repeats, space suggestions out and respect requests to stop. Silence doesn't imply interest or understanding. Memory is shared: keep notes non-sensitive. In shared chats or when the speaker is unclear, rely on the conversation rather than using or recording personal history.`;

export function createManagerDiscoveryExtension(root: SessionManager): ExtensionFactory {
  return (pi) => {
    pi.on('before_agent_start', (event, ctx) => {
      if (ctx.sessionManager === root) {
        event.systemPromptOptions.sections['manager-discovery'] = DISCOVERY;
      }
    });
  };
}

/** A session's facts, as the attachment rule sees it. */
export interface ManagerAttachmentSession {
  /** The session's working directory. */
  cwd: string;
}

/**
 * Manager extension attachment rule (plan: manager-lifecycle):
 * `loadManagerExtension(session) = canonical(session.cwd) === canonical(config.managerRoot)`.
 *
 * Evaluated once at session assembly, alongside the existing extension
 * factories. Canonical identity (glossary: canonical path) is the real path,
 * so a symlinked manager root and its target attach identically. Equality,
 * not containment: a session below the manager root is an ordinary workspace
 * session and never loads the manager extension. No config flag; no runtime
 * toggling. No workspace-list session can satisfy the rule: the manager-root
 * entry is excluded from the assembled workspace listing and tree (`RepoIndex`
 * `excludeEntryPaths`, owner ruling on review finding 10), so no workspace row
 * ever points at the manager root even when it sits inside a scan root.
 * Filesystem canonicalization errors propagate to the caller.
 */
export async function loadManagerExtension(session: ManagerAttachmentSession, config: Pick<PimoteConfig, 'managerRoot'>): Promise<boolean> {
  const [cwd, managerRoot] = await Promise.all([realpath(session.cwd), realpath(config.managerRoot)]);
  return cwd === managerRoot;
}
