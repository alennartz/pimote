import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { CHAT_AUTHOR_INSTRUCTIONS, CHAT_SHARED } from './session-chat-posts.js';

interface PresenceChange {
  participants: ReadonlyArray<string>;
  changes: ReadonlyArray<string>;
}

function isPresenceChange(data: unknown): data is PresenceChange {
  return (
    typeof data === 'object' &&
    data !== null &&
    'participants' in data &&
    Array.isArray(data.participants) &&
    data.participants.every((name) => typeof name === 'string') &&
    'changes' in data &&
    Array.isArray(data.changes) &&
    data.changes.every((line) => typeof line === 'string')
  );
}

export class SessionChatPresence {
  private participants = new Set<string>();
  private readonly changes: Array<string> = [];

  constructor(
    private readonly entries: () => ReadonlyArray<SessionEntry>,
    private readonly save: (change: PresenceChange) => void,
    private readonly apply: (instructions: string, submissionIds?: ReadonlySet<string>) => void,
  ) {
    const history = entries();
    let lastChange = -1;
    for (const [index, entry] of history.entries()) {
      if (entry.type !== 'custom' || entry.customType !== CHAT_SHARED || !isPresenceChange(entry.data)) {
        continue;
      }
      const participants = new Set(entry.data.participants);
      if (participants.size >= 2 || this.participants.size >= 2) {
        this.changes.push(...entry.data.changes);
        lastChange = index;
      }
      this.participants = participants;
    }
    if (lastChange >= 0) {
      this.publish(this.participants.size < 2 ? history.slice(0, lastChange) : undefined);
    }
  }

  refresh(users: ReadonlyArray<string>): void {
    const previous = this.participants;
    const participants = new Set(users);
    this.participants = participants;
    if (participants.size < 2 && previous.size < 2) {
      return;
    }

    const joined = [...participants].filter((name) => !previous.has(name));
    const left = [...previous].filter((name) => !participants.has(name));
    if (!joined.length && !left.length) {
      return;
    }
    const changes = [...joined.map((name) => `${JSON.stringify(name)} joined the chat.`), ...left.map((name) => `${JSON.stringify(name)} left the chat.`)];
    this.save({ participants: [...participants], changes });
    this.changes.push(...changes);
    this.publish(participants.size < 2 ? this.entries() : undefined);
  }

  private publish(sharedHistory?: ReadonlyArray<SessionEntry>): void {
    const submissionIds = sharedHistory && new Set(sharedHistory.flatMap((entry) => (entry.type === 'message' && entry.submission ? [entry.submission.id] : [])));
    this.apply([CHAT_AUTHOR_INSTRUCTIONS, ...this.changes].join('\n'), submissionIds);
  }
}
