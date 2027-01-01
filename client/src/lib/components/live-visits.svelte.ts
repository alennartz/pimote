import type { LiveGuest, LiveAgentEvent } from '@pimote/shared';
import { SvelteMap } from 'svelte/reactivity';
import { connection } from '#lib/stores/connection.svelte.js';
import type { Entry } from './rotation-view.js';

export type Visit = LiveGuest & { running: boolean };
const duration = 3500;

// One turn per Agent and per tile. Coalesce bursts to the latest pending
// reply per Agent rather than playing a backlog of stale conversations.
export class LiveVisits {
  readonly playing = new SvelteMap<string, LiveAgentEvent>();
  readonly lastHost = new SvelteMap<string, string>();
  private readonly pending = new SvelteMap<string, { post: LiveAgentEvent; at: number }>();
  private readonly timers = new SvelteMap<string, ReturnType<typeof setTimeout>>();

  private advance() {
    for (const [id, { post, at }] of this.pending) {
      if (Date.now() - at > 2 * duration || document.hidden) {
        this.pending.delete(id);
        continue;
      }
      if (this.playing.has(id) || [...this.playing.values()].some((active) => active.conversationId === post.conversationId)) {
        continue;
      }
      this.pending.delete(id);
      if (post.type === 'guest_reply') {
        this.lastHost.set(id, post.conversationId);
      }
      this.playing.set(id, post);
      this.timers.set(
        id,
        setTimeout(() => {
          this.playing.delete(id);
          this.timers.delete(id);
          this.advance();
        }, duration),
      );
    }
  }

  retain(entries: Map<string, Entry>) {
    const eligible = (id: string) => entries.has(id) && !entries.get(id)?.row?.park;
    for (const [id, { post }] of this.pending) {
      if (!eligible(post.conversationId)) {
        this.pending.delete(id);
      }
    }
    for (const [id, host] of this.lastHost) {
      if (!eligible(host)) {
        this.lastHost.delete(id);
      }
    }
    for (const [id, post] of this.playing) {
      if (eligible(post.conversationId)) {
        continue;
      }
      clearTimeout(this.timers.get(id));
      this.timers.delete(id);
      this.playing.delete(id);
    }
    this.advance();
  }

  listen(entries: () => Map<string, Entry>) {
    const off = connection.onEvent((event) => {
      if (document.hidden || (event.type !== 'guest_reply' && event.type !== 'team_exchange')) {
        return;
      }
      const entry = entries().get(event.conversationId);
      if (!entry || entry.row?.park) {
        return;
      }
      const current = this.playing.get(event.agentId);
      if (current?.conversationId === event.conversationId && current.entryId === event.entryId) {
        return;
      }
      this.pending.set(event.agentId, { post: event, at: Date.now() });
      this.advance();
    });
    const clear = () => {
      this.timers.forEach(clearTimeout);
      this.timers.clear();
      this.playing.clear();
      this.lastHost.clear();
      this.pending.clear();
    };
    const disconnected = connection.onDisconnect(clear);
    document.addEventListener('visibilitychange', clear);
    return () => {
      off();
      disconnected();
      document.removeEventListener('visibilitychange', clear);
      clear();
    };
  }

  byHost(runs: Array<LiveGuest> = []) {
    const visits: Array<Visit> = runs.map((run) => ({ ...run, running: true }));
    // The run can settle before the public reply arrives. Keep its last words
    // on the destination tile without inventing active presence.
    for (const post of this.playing.values()) {
      if (post.type !== 'guest_reply' || runs.some((run) => run.agentId === post.agentId && run.conversationId === post.conversationId)) {
        continue;
      }
      visits.push({ agentId: post.agentId, name: post.name, conversationId: post.conversationId, running: false });
    }
    return Map.groupBy(visits, (visit) => visit.conversationId);
  }
}

export function agentColor(id: string) {
  let hash = 0;
  for (const character of id) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return `oklch(73% 0.15 ${hash % 360})`;
}
