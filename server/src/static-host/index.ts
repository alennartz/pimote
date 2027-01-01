import type { ExtensionFactory, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { jsonToolResult } from '../tool-result.js';
import { PI_READ_IMAGE_GUIDELINE } from './prompt.js';
import type { StaticHostRegistry } from './registry.js';
import { createStaticHostConversation } from './conversation.js';
import type { StaticHostConversation } from './conversation.js';
import type { StaticHostStore } from './store.js';
import { reportTools, RegisterToolOutputSchema, RemoveToolOutputSchema } from './tools.js';

export { InMemoryStaticHostRegistry } from './registry.js';
export type { StaticHostRegistry, StaticHostRegistration, StaticHostCardMetadata } from './registry.js';
export { FileStaticHostStore } from './store.js';
export type { StaticHostStore, StaticHostStoreEntry, StaticHostStoreFile } from './store.js';
export { serveStaticHostRoute } from './http-handler.js';
export { gcStaticHostStore } from './gc.js';
export { createStaticHostConversation } from './conversation.js';
export type { CreateStaticHostConversationOptions, StaticHostConversation } from './conversation.js';
export type { RegisterToolInput, RegisterToolOutput, RemoveToolInput, RemoveToolOutput } from './tools.js';

export interface CreateStaticHostExtensionOptions {
  registry: StaticHostRegistry;
  store: StaticHostStore;
  /** Manager artifacts outlive their ephemeral conversation until its resource lease expires. */
  retainOnShutdown?: boolean;
  /** Snapshot bundles owned by an ephemeral workspace before registration. */
  prepareFolder?: (folder: string) => Promise<string>;
}

/** Build the Pi extension adapter for conversation-scoped static reports. */
export function createStaticHostExtension(opts: CreateStaticHostExtensionOptions): ExtensionFactory {
  const { registry, store } = opts;

  return (pi: ExtensionAPI) => {
    const conversations = new Map<string, StaticHostConversation>();

    function staticHostConversation(ctx: ExtensionContext): StaticHostConversation {
      const conversationId = ctx.sessionManager.getSessionId();
      const existing = conversations.get(conversationId);
      if (existing) {
        return existing;
      }
      const conversation = createStaticHostConversation({
        registry,
        store,
        conversationId,
        emitCards: (cards) => pi.events.emit('pimote:panels', { type: 'cards', namespace: 'static-host', cards }),
        emitNavigate: (url) => pi.events.emit('pimote:navigate', { url }),
      });
      conversations.set(conversationId, conversation);
      return conversation;
    }

    pi.registerTool({
      ...reportTools.host,
      promptGuidelines: [PI_READ_IMAGE_GUIDELINE, ...reportTools.host.promptGuidelines],
      exposure: 'direct',
      outputSchema: RegisterToolOutputSchema,
      execute: async (_callId, input, _abort, _meta, ctx) => {
        const conversation = staticHostConversation(ctx);
        const folder = opts.prepareFolder ? await opts.prepareFolder(input.folder) : input.folder;
        return jsonToolResult(await conversation.register({ ...input, folder }));
      },
    });

    pi.registerTool({
      ...reportTools.remove,
      exposure: 'direct',
      outputSchema: RemoveToolOutputSchema,
      execute: async (_callId, input, _abort, _meta, ctx) => {
        return jsonToolResult(await staticHostConversation(ctx).remove(input));
      },
    });

    pi.on('session_start', async (_ev: unknown, ctx: ExtensionContext) => {
      await staticHostConversation(ctx).activate();
    });

    pi.on('session_shutdown', async (_ev: unknown, ctx: ExtensionContext) => {
      const conversationId = ctx.sessionManager.getSessionId();
      const conversation = conversations.get(conversationId);
      conversations.delete(conversationId);
      if (!opts.retainOnShutdown) {
        await conversation?.deactivate();
      }
    });
  };
}
