import type { Card } from '../../../shared/dist/index.js';
import type { StaticHostRegistry, StaticHostRegistration } from './registry.js';
import type { StaticHostStore, StaticHostStoreEntry } from './store.js';
import { executeRegisterTool, executeRemoveTool, resolveSlugCollision, withStaticHostMutation } from './tools.js';
import type { RegisterToolInput, RegisterToolOutput, RemoveToolInput, RemoveToolOutput, ToolDeps } from './tools.js';

export interface CreateStaticHostConversationOptions {
  registry: StaticHostRegistry;
  store: StaticHostStore;
  conversationId: string;
  emitCards: (cards: Array<Card>) => void;
  emitNavigate: (url: string) => void;
}

export interface StaticHostConversation {
  /** Restore saved routes and publish their cards without navigating. */
  activate(): Promise<void>;
  /** Stop tool mutations and release the routes without deleting their saved entries. */
  deactivate(): Promise<void>;
  cards(): Array<Card>;
  register(input: RegisterToolInput): Promise<RegisterToolOutput>;
  remove(input: RemoveToolInput): Promise<RemoveToolOutput>;
}

function toCard({ slug, cardMetadata: { title, tag, color } }: StaticHostRegistration): Card {
  const card: Card = { id: `static-host:${slug}`, header: { title }, href: `/s/${slug}/` };
  if (tag !== undefined) {
    card.header.tag = tag;
  }
  if (color !== undefined) {
    card.color = color;
  }
  return card;
}

function reconcileEntries(entries: Array<StaticHostStoreEntry>, conversationId: string, registry: StaticHostRegistry): Array<StaticHostStoreEntry> {
  const replayed: Array<StaticHostStoreEntry> = [];
  for (const entry of entries) {
    const active = registry.findByFolderPath(entry.folderPath);
    if (active) {
      if (active.conversationId === conversationId && !replayed.some(({ slug }) => slug === active.slug)) {
        replayed.push(active.slug === entry.slug ? entry : { ...entry, slug: active.slug });
      }
      continue;
    }

    const slug = resolveSlugCollision(entry.slug, registry);
    try {
      registry.register({ slug, folderPath: entry.folderPath, conversationId, cardMetadata: entry.cardMetadata });
      replayed.push(slug === entry.slug ? entry : { ...entry, slug });
    } catch (error) {
      console.warn(`[static-host] dropping unregisterable entry ${entry.slug} for conversation ${conversationId}`, error);
    }
  }
  return replayed;
}

/**
 * Use one instance per live runtime. Activate before calling tools. When
 * deactivation starts, no new tool transaction can start. Earlier transactions
 * finish before route cleanup. To reopen, wait for deactivation and create a
 * new instance for the same conversation ID.
 */
export function createStaticHostConversation({ registry, store, conversationId, emitCards, emitNavigate }: CreateStaticHostConversationOptions): StaticHostConversation {
  let deactivation: Promise<void> | undefined;
  const cards = () => registry.listForConversation(conversationId).map(toCard);
  const emitPanelCards = () => emitCards(cards());

  function assertOpen(): void {
    if (deactivation) {
      throw new Error('Static host conversation is closed');
    }
  }

  const toolDeps: ToolDeps = {
    registry,
    store,
    conversationId,
    emitPanelCards,
    emitNavigate,
    assertOpen,
  };

  return {
    async activate() {
      assertOpen();
      await withStaticHostMutation(registry, async () => {
        const file = await store.read(conversationId);
        if (file) {
          const entries = reconcileEntries(file.entries, conversationId, registry);
          if (entries.length !== file.entries.length || entries.some((entry, i) => entry !== file.entries[i])) {
            await store.write(conversationId, { version: 1, entries });
          }
          emitPanelCards();
        }
      });
    },
    deactivate() {
      deactivation ??= withStaticHostMutation(registry, async () => {
        registry.unregisterAllForConversation(conversationId);
      });
      return deactivation;
    },
    cards,
    async register(input) {
      assertOpen();
      return executeRegisterTool(input, toolDeps);
    },
    async remove(input) {
      assertOpen();
      return executeRemoveTool(input, toolDeps);
    },
  };
}
