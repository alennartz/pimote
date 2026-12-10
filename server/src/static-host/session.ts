import type { Card } from '../../../shared/dist/index.js';
import type { StaticHostRegistry, StaticHostRegistration } from './registry.js';
import type { StaticHostStore, StaticHostStoreEntry } from './store.js';
import { executeRegisterTool, executeRemoveTool, resolveSlugCollision, withStaticHostMutation } from './tools.js';
import type { RegisterToolInput, RegisterToolOutput, RemoveToolInput, RemoveToolOutput, ToolDeps } from './tools.js';

export interface CreateStaticHostSessionOptions {
  registry: StaticHostRegistry;
  store: StaticHostStore;
  sessionId: string;
  emitCards: (cards: Array<Card>) => void;
  emitNavigate: (url: string) => void;
}

export interface StaticHostSession {
  /** Restore saved routes and publish their cards without navigating. */
  activate(): Promise<void>;
  /** Stop tool mutations and release the routes without deleting their saved entries. */
  deactivate(): Promise<void>;
  cards(): Array<Card>;
  register(input: RegisterToolInput): Promise<RegisterToolOutput>;
  remove(input: RemoveToolInput): Promise<RemoveToolOutput>;
}

interface StaticHostLifecycle {
  deactivation?: Promise<void>;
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

function reconcileEntries(entries: Array<StaticHostStoreEntry>, sessionId: string, registry: StaticHostRegistry): Array<StaticHostStoreEntry> {
  const replayed: Array<StaticHostStoreEntry> = [];
  for (const entry of entries) {
    const active = registry.findByFolderPath(entry.folderPath);
    if (active) {
      if (active.sessionId === sessionId && !replayed.some(({ slug }) => slug === active.slug)) {
        replayed.push(active.slug === entry.slug ? entry : { ...entry, slug: active.slug });
      }
      continue;
    }

    const slug = resolveSlugCollision(entry.slug, registry);
    try {
      registry.register({ slug, folderPath: entry.folderPath, sessionId, cardMetadata: entry.cardMetadata });
      replayed.push(slug === entry.slug ? entry : { ...entry, slug });
    } catch (error) {
      console.warn(`[static-host] dropping unregisterable entry ${entry.slug} for session ${sessionId}`, error);
    }
  }
  return replayed;
}

/**
 * Use one instance per live runtime. Activate before calling tools. When
 * deactivation starts, no new tool transaction can start. Earlier transactions
 * finish before route cleanup. To reopen, wait for deactivation and create a
 * new instance for the same session ID.
 */
export function createStaticHostSession({ registry, store, sessionId, emitCards, emitNavigate }: CreateStaticHostSessionOptions): StaticHostSession {
  const lifecycle: StaticHostLifecycle = {};
  const cards = () => registry.listForSession(sessionId).map(toCard);
  const emitPanelCards = () => emitCards(cards());

  function assertOpen(): void {
    if (lifecycle.deactivation) {
      throw new Error('Static host session is closed');
    }
  }

  const toolDeps: ToolDeps = {
    registry,
    store,
    sessionId,
    emitPanelCards,
    emitNavigate,
    assertOpen,
  };

  return {
    async activate() {
      assertOpen();
      await withStaticHostMutation(registry, async () => {
        const file = await store.read(sessionId);
        if (file) {
          const entries = reconcileEntries(file.entries, sessionId, registry);
          if (entries.length !== file.entries.length || entries.some((entry, i) => entry !== file.entries[i])) {
            await store.write(sessionId, { version: 1, entries });
          }
          emitPanelCards();
        }
      });
    },
    deactivate() {
      lifecycle.deactivation ??= withStaticHostMutation(registry, async () => {
        registry.unregisterAllForSession(sessionId);
      });
      return lifecycle.deactivation;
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
