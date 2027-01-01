import { isTeamConversationId } from '@pimote/shared';
import { isObject } from '../wire-guards.js';
import { connection } from './connection.svelte.js';

export interface Directory {
  conversationId: string;
  names: Array<string>;
  children?: Record<string, string>;
  key: string;
}

export function openBrowserSocket(directory: Directory, name: string, mode: 'viewer' | 'preview') {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- one WebSocket handshake
  const query = new URLSearchParams({ clientId: connection.clientId, conversationId: directory.conversationId, name, mode });
  return new WebSocket(`${protocol}//${location.host}/ws/browser?${query}`, directory.key);
}

class ConversationBrowsers {
  current = $state.raw<Directory>();

  watch(conversationId: string, viewer: boolean) {
    if (isTeamConversationId(conversationId)) {
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let pending = false;
    const refresh = async () => {
      if (!active || pending) {
        return;
      }
      clearTimeout(timer);
      if (!viewer && document.hidden) {
        return;
      }
      pending = true;
      try {
        const { success, data } = await connection.send({ type: 'get_conversation_browsers', conversationId });
        if (!active) {
          return;
        }
        if (!success || !data || typeof data !== 'object' || !('names' in data) || !Array.isArray(data.names) || !('key' in data) || typeof data.key !== 'string') {
          this.current = undefined;
          return;
        }
        const names = data.names.filter((name): name is string => typeof name === 'string');
        const children: Record<string, string> = {};
        if ('children' in data && isObject(data.children)) {
          for (const [path, name] of Object.entries(data.children)) {
            if (typeof name === 'string' && names.includes(name)) {
              children[path] = name;
            }
          }
        }
        if (this.current?.key !== data.key || this.current.names.join('\0') !== names.join('\0') || JSON.stringify(this.current.children) !== JSON.stringify(children)) {
          this.current = { conversationId, names, children, key: data.key };
        }
      } catch {
        if (active) {
          this.current = undefined;
        }
      } finally {
        pending = false;
        if (active) {
          timer = setTimeout(() => void refresh(), viewer ? 3000 : 5000);
        }
      }
    };
    const visibility = () => void refresh();
    document.addEventListener('visibilitychange', visibility);
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      this.current = undefined;
    };
  }
}

export const conversationBrowsers = new ConversationBrowsers();
