import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { CHAT_AUTHOR_INSTRUCTIONS, CHAT_SHARED } from './session-chat-posts.js';

interface PresenceChange {
  participants: ReadonlyArray<string>;
  changes: ReadonlyArray<string>;
}

function readPresenceChange(data: unknown): PresenceChange | undefined {
  if (
    typeof data === 'object' &&
    data !== null &&
    'participants' in data &&
    Array.isArray(data.participants) &&
    data.participants.every((name): name is string => typeof name === 'string') &&
    'changes' in data &&
    Array.isArray(data.changes) &&
    data.changes.every((line): line is string => typeof line === 'string')
  ) {
    return { participants: data.participants, changes: data.changes };
  }
  return undefined;
}

export class SessionChatPresence {
  private enabled = false;
  private applied = false;
  private participants = new Set<string>();
  private changes: Array<string> = [];

  constructor(
    entries: ReadonlyArray<SessionEntry>,
    private readonly save: (change: PresenceChange) => void,
    private readonly apply: (instructions: string) => void,
  ) {
    for (const entry of entries) {
      if (entry.type !== 'custom' || entry.customType !== CHAT_SHARED) {
        continue;
      }
      this.enabled = true;
      const change = readPresenceChange(entry.data);
      if (change) {
        this.participants = new Set(change.participants);
        this.changes.push(...change.changes);
      }
    }
  }

  refresh(users: ReadonlyArray<string>): void {
    const participants = new Set(users);
    const joined = [...participants].filter((name) => !this.participants.has(name));
    const left = [...this.participants].filter((name) => !participants.has(name));
    this.participants = participants;
    if (!this.enabled && participants.size < 2) {
      return;
    }
    const changes = [...joined.map((name) => `${JSON.stringify(name)} joined the chat.`), ...left.map((name) => `${JSON.stringify(name)} left the chat.`)];
    if (!this.enabled || changes.length > 0) {
      this.save({ participants: [...participants], changes });
      this.changes.push(...changes);
      this.enabled = true;
      this.applied = false;
    }
    if (!this.applied) {
      this.apply([CHAT_AUTHOR_INSTRUCTIONS, ...this.changes].join('\n'));
      this.applied = true;
    }
  }
}
