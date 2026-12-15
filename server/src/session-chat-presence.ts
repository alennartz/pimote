import { CHAT_AUTHOR_INSTRUCTIONS } from './session-chat-posts.js';

export class SessionChatPresence {
  private participants = new Set<string>();
  private changes: Array<string> = [];

  constructor(
    private markedSharedForRecap: boolean,
    private readonly markShared: () => void,
    private readonly apply: (instructions: string | undefined) => void,
  ) {}

  refresh(users: ReadonlyArray<string>): void {
    const previous = this.participants;
    const participants = new Set(users);
    this.participants = participants;
    if (participants.size < 2) {
      this.changes = [];
      this.apply(undefined);
      return;
    }

    if (!this.markedSharedForRecap) {
      this.markShared();
      this.markedSharedForRecap = true;
    }
    const joined = [...participants].filter((name) => !previous.has(name));
    const left = [...previous].filter((name) => !participants.has(name));
    if (!joined.length && !left.length) {
      return;
    }
    this.changes.push(...joined.map((name) => `${JSON.stringify(name)} joined the chat.`), ...left.map((name) => `${JSON.stringify(name)} left the chat.`));
    this.apply([CHAT_AUTHOR_INSTRUCTIONS, ...this.changes].join('\n'));
  }
}
