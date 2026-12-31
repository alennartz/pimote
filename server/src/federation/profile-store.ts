import { basename, dirname } from 'node:path';
import type { ReorderConversationsResponseData, UserConversationsChangedEvent } from '../../../shared/dist/index.js';
import { FileConversationJsonStore } from '../conversation-json-store.js';
import { conversationOrder } from '../user-profiles.js';
import { originOf } from './identity.js';
import type { Origin } from './wire.js';

type Preferences = Pick<UserConversationsChangedEvent, 'order' | 'selectedConversationId' | 'orderVersion'>;

type Listener = (automatic: boolean) => void;

function isPreferences(value: unknown): value is Preferences {
  return (
    typeof value === 'object' &&
    value !== null &&
    'order' in value &&
    Array.isArray(value.order) &&
    value.order.every((id) => typeof id === 'string') &&
    'selectedConversationId' in value &&
    (value.selectedConversationId === null || typeof value.selectedConversationId === 'string') &&
    'orderVersion' in value &&
    Number.isSafeInteger(value.orderVersion)
  );
}

function isDocument(value: unknown): value is Record<string, Preferences> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isPreferences);
}

/** Only the presentation of a user's union is local. Addresses in this file
 * cannot open conversations: membership always comes from an origin snapshot. */
export class ProfileStore {
  private readonly file: FileConversationJsonStore<Record<string, Preferences>>;
  private readonly key: string;
  private readonly users = new Map<string, Preferences>();
  private readonly listeners = new Map<Listener, string>();
  private saving = Promise.resolve();
  readonly ready: Promise<void>;

  constructor(path: string) {
    this.file = new FileConversationJsonStore(dirname(path), isDocument);
    this.key = basename(path, '.json');
    this.ready = this.file
      .read(this.key)
      .catch((error: unknown) => {
        console.error('[federation] Could not read profiles', error);
      })
      .then((document) => {
        for (const [user, preferences] of Object.entries(document ?? {})) {
          this.users.set(user, preferences);
        }
      });
  }

  subscribe(user: string, listener: Listener) {
    this.listeners.set(listener, user);
    return () => this.listeners.delete(listener);
  }

  private save(user: string, preferences: Preferences) {
    this.users.set(user, preferences);
    const write = this.saving.then(() => this.file.write(this.key, Object.fromEntries(this.users)));
    this.saving = write.catch((error: unknown) => console.error('[federation] Could not save profile', error));
    return write;
  }

  private notify(user: string, except: Listener, automatic = false) {
    for (const [listener, name] of this.listeners) {
      if (user === name && listener !== except) {
        listener(automatic);
      }
    }
  }

  project(user: string, snapshots: ReadonlySet<Origin>, members: ReadonlySet<string>, initialSelection: string | null): Preferences {
    const current = this.users.get(user) ?? { order: [], orderVersion: 0, selectedConversationId: initialSelection };
    // Only a new origin snapshot can retire an address. An outage, or a
    // sibling connection awaiting its own update, isn't an empty origin.
    const keep = (id: string) => members.has(id) || !snapshots.has(originOf(id));
    const added = [...members].filter((id) => snapshots.has(originOf(id)));
    const order = [...new Set([...current.order.filter(keep), ...added])];
    const selectedConversationId = current.selectedConversationId && keep(current.selectedConversationId) ? current.selectedConversationId : null;
    if (selectedConversationId !== current.selectedConversationId || order.length !== current.order.length || order.some((id, i) => current.order[i] !== id)) {
      void this.save(user, { ...current, order, selectedConversationId });
    }
    return {
      order: conversationOrder(members, order),
      selectedConversationId: selectedConversationId && members.has(selectedConversationId) ? selectedConversationId : null,
      orderVersion: current.orderVersion,
    };
  }

  async select(user: string, id: string, actor: Listener, automatic: boolean) {
    const current = this.users.get(user);
    if (current && current.selectedConversationId !== id && current.order.includes(id)) {
      await this.save(user, { ...current, selectedConversationId: id });
      this.notify(user, actor, automatic);
    }
  }

  async reorder(user: string, requested: Array<string>, version: number, actor: Listener): Promise<ReorderConversationsResponseData> {
    const current = this.users.get(user) ?? { order: [], orderVersion: 0, selectedConversationId: null };
    if (current.orderVersion !== version) {
      return { accepted: false, orderVersion: current.orderVersion };
    }
    const order = conversationOrder(new Set(current.order), requested);
    const orderVersion = current.orderVersion + 1;
    await this.save(user, { ...current, order, orderVersion });
    this.notify(user, actor);
    return { accepted: true, orderVersion };
  }
}
