import type { ExtensionFactory, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { oneOf, opt, str } from '@earendil-works/pi-schema';
import { jsonToolResult } from '../tool-result.js';
import { toolObject } from '../tool-parameters.js';
import type { StaticHostRegistry } from './registry.js';
import { createStaticHostSession } from './session.js';
import type { StaticHostSession } from './session.js';
import type { StaticHostStore } from './store.js';
import { RegisterToolOutputSchema, RemoveToolOutputSchema } from './tools.js';
import {
  STATIC_HOST_TOOL_DESCRIPTION,
  STATIC_HOST_TOOL_GUIDELINES,
  STATIC_HOST_TOOL_SNIPPET,
  STATIC_HOST_REMOVE_TOOL_DESCRIPTION,
  STATIC_HOST_REMOVE_TOOL_SNIPPET,
} from './prompt.js';

export { InMemoryStaticHostRegistry } from './registry.js';
export type { StaticHostRegistry, StaticHostRegistration, StaticHostCardMetadata } from './registry.js';
export { FileStaticHostStore } from './store.js';
export type { StaticHostStore, StaticHostStoreEntry, StaticHostStoreFile } from './store.js';
export { serveStaticHostRoute } from './http-handler.js';
export { gcStaticHostStore } from './gc.js';
export { createStaticHostSession } from './session.js';
export type { CreateStaticHostSessionOptions, StaticHostSession } from './session.js';
export type { RegisterToolInput, RegisterToolOutput, RemoveToolInput, RemoveToolOutput } from './tools.js';

export interface CreateStaticHostExtensionOptions {
  registry: StaticHostRegistry;
  store: StaticHostStore;
  /** Manager artifacts outlive their ephemeral session until its resource lease expires. */
  retainOnShutdown?: boolean;
  /** Snapshot bundles owned by an ephemeral workspace before registration. */
  prepareFolder?: (folder: string) => Promise<string>;
}

/** Build the Pi extension adapter for session-scoped static reports. */
export function createStaticHostExtension(opts: CreateStaticHostExtensionOptions): ExtensionFactory {
  const { registry, store } = opts;

  return (pi: ExtensionAPI) => {
    const sessions = new Map<string, StaticHostSession>();

    function staticHostSession(ctx: ExtensionContext): StaticHostSession {
      const sessionId = ctx.sessionManager.getSessionId();
      const existing = sessions.get(sessionId);
      if (existing) {
        return existing;
      }
      const session = createStaticHostSession({
        registry,
        store,
        sessionId,
        emitCards: (cards) => pi.events.emit('pimote:panels', { type: 'cards', namespace: 'static-host', cards }),
        emitNavigate: (url) => pi.events.emit('pimote:navigate', { url }),
      });
      sessions.set(sessionId, session);
      return session;
    }

    pi.registerTool({
      name: 'pimote_static_host',
      label: 'Host static bundle',
      description: STATIC_HOST_TOOL_DESCRIPTION,
      promptSnippet: STATIC_HOST_TOOL_SNIPPET,
      promptGuidelines: STATIC_HOST_TOOL_GUIDELINES,
      exposure: 'direct',
      annotations: { idempotentHint: true },
      parameters: toolObject({
        slug: str({ description: 'Requested URL identifier of 1–64 characters, using lowercase letters, digits, and single separating hyphens.' }),
        folder: str({ description: 'Absolute path to a bundle directory containing index.html.' }),
        title: str({ description: 'Title displayed on the panel card.' }),
        tag: opt(str({ description: 'Short tag beside the title, with no tag displayed when omitted or empty.' })),
        color: opt(
          oneOf(['accent', 'active', 'success', 'warning', 'error', 'muted'], {
            description:
              'Semantic card accent: active while work is in flight, success when settled without an error, warning for caution, error for failure, muted for low priority, or accent for general emphasis. Omit for an ordinary border.',
          }),
        ),
      }),
      outputSchema: RegisterToolOutputSchema,
      execute: async (_callId, input, _abort, _meta, ctx) => {
        const session = staticHostSession(ctx);
        const folder = opts.prepareFolder ? await opts.prepareFolder(input.folder) : input.folder;
        return jsonToolResult(await session.register({ ...input, folder }));
      },
    });

    pi.registerTool({
      name: 'pimote_static_host_remove',
      label: 'Remove hosted bundle',
      description: STATIC_HOST_REMOVE_TOOL_DESCRIPTION,
      promptSnippet: STATIC_HOST_REMOVE_TOOL_SNIPPET,
      promptGuidelines: [],
      exposure: 'direct',
      parameters: toolObject({
        slug: str({ description: 'Resolved slug returned by pimote_static_host.' }),
      }),
      annotations: { destructiveHint: true },
      outputSchema: RemoveToolOutputSchema,
      execute: async (_callId, input, _abort, _meta, ctx) => {
        return jsonToolResult(await staticHostSession(ctx).remove(input));
      },
    });

    pi.on('session_start', async (_ev: unknown, ctx: ExtensionContext) => {
      await staticHostSession(ctx).activate();
    });

    pi.on('session_shutdown', async (_ev: unknown, ctx: ExtensionContext) => {
      if (!opts.retainOnShutdown) {
        await staticHostSession(ctx).deactivate();
      }
    });
  };
}
