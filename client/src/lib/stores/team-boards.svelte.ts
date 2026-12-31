import type { SubagentBoard, SubagentBoardPost } from '@pimote/shared';
import { SUBAGENT_BOARD_MESSAGE_LIMIT } from '@pimote/shared';
import { isObject } from '../wire-guards.js';
import { connection, isConnectionLossError } from './connection.svelte.js';
import { getBoardReadPosition, setBoardReadPosition } from './persistence.js';

function isPost(value: unknown, boardId: string): value is SubagentBoardPost {
  return (
    isObject(value) &&
    'boardId' in value &&
    value.boardId === boardId &&
    'sequence' in value &&
    typeof value.sequence === 'number' &&
    Number.isSafeInteger(value.sequence) &&
    value.sequence > 0 &&
    'timestamp' in value &&
    typeof value.timestamp === 'number' &&
    Number.isFinite(value.timestamp) &&
    'author' in value &&
    typeof value.author === 'string' &&
    'message' in value &&
    typeof value.message === 'string' &&
    'mentions' in value &&
    Array.isArray(value.mentions) &&
    value.mentions.every((name) => typeof name === 'string') &&
    'kind' in value &&
    (value.kind === 'post' || value.kind === 'assignment')
  );
}

/** Keep loaded pages with their team so returning to an older post doesn't require paging back again. */
class BoardHistory {
  posts = $state.raw<ReadonlyArray<SubagentBoardPost>>([]);
  loading = $state(false);
  private readonly arrivals: Array<SubagentBoardPost> = [];
  error = $state.raw<{ message: string; before?: number } | null>(null);

  constructor(private readonly board: TeamBoard) {}

  get latest(): number {
    return this.posts.at(-1)?.sequence ?? 0;
  }

  append(post: SubagentBoardPost): void {
    // A gap (including a reconnect without replay) needs a fresh page, not a jump over missing posts.
    if (post.sequence === this.latest + 1) {
      this.posts = [...this.posts, post];
    } else if (this.loading && post.sequence > this.latest) {
      this.arrivals.push(post);
    }
  }

  async read(before?: number): Promise<void> {
    if (this.loading) {
      return;
    }
    const { conversationId, boardId, latest } = this.board;
    this.loading = true;
    this.error = null;
    try {
      const response = await connection.send({ type: 'subagent_board_read', conversationId, boardId, before });
      if (!response.success) {
        throw new Error(response.error ?? 'Could not load posts.');
      }
      const data = response.data;
      if (!isObject(data) || !('posts' in data) || !Array.isArray(data.posts) || !data.posts.every((post): post is SubagentBoardPost => isPost(post, boardId))) {
        throw new Error('Could not read the posts for this board.');
      }
      const page = data.posts;
      if (!page.length || (before === undefined && (page.at(-1)?.sequence ?? 0) < latest)) {
        throw new Error('This board’s history is not up to date.');
      }
      const merged = [...this.posts, ...page, ...this.arrivals].sort((a, b) => a.sequence - b.sequence);
      this.posts = merged.filter((post, index) => post.sequence !== merged[index - 1]?.sequence);
      this.board.latest = Math.max(this.board.latest, this.latest);
    } catch (error) {
      if (connection.ready || !isConnectionLossError(error)) {
        this.error = { message: error instanceof Error ? error.message : String(error), before };
      }
    } finally {
      this.arrivals.length = 0;
      this.loading = false;
    }
  }
}

export class TeamBoard {
  readonly conversationId: string;
  readonly boardId: string;
  readonly label: string;
  readonly parentPath: SubagentBoard['parentPath'];
  members = $state.raw<ReadonlyArray<string>>([]);
  latest = $state(0);
  seen = $state(0);
  readonly history = new BoardHistory(this);
  private watching = false;
  /** Null follows the latest post. Zero is the top of a thread the reader scrolled back through. */
  scrollTop = $state<number | null>(null);
  draft = $state('');
  posting = $state(false);
  postError = $state('');

  constructor(conversationId: string, board: SubagentBoard) {
    this.conversationId = conversationId;
    this.boardId = board.boardId;
    this.parentPath = board.parentPath;
    this.label = board.parentPath.length ? board.parentPath.join(' / ') + ' board' : 'Root board';
    this.seen = Math.min(board.latest, getBoardReadPosition(conversationId, board.boardId));
    this.update(board);
  }

  get unread(): number {
    return this.latest - this.seen;
  }

  get remaining(): number {
    return SUBAGENT_BOARD_MESSAGE_LIMIT - this.draft.length;
  }

  get canPost(): boolean {
    return !this.posting && this.remaining >= 0 && Boolean(this.draft.trim());
  }

  memberName(member: string): string {
    if (member === 'user') {
      return 'You';
    }
    return member === 'parent' ? (this.parentPath.at(-1) ?? 'parent') : member;
  }

  authorPath(author: string): SubagentBoard['parentPath'] | null {
    if (author === 'user' || !this.members.includes(author)) {
      return null;
    }
    return author === 'parent' ? this.parentPath : [...this.parentPath, author];
  }

  update(board: SubagentBoard): void {
    this.members = board.members;
    this.latest = Math.max(this.latest, board.latest);
  }

  receive(post: SubagentBoardPost): void {
    this.latest = Math.max(this.latest, post.sequence);
    if (this.watching) {
      this.history.append(post);
    }
  }

  watch(): () => void {
    this.watching = true;
    return () => {
      this.watching = false;
    };
  }

  markRead(sequence: number): void {
    if (sequence <= this.seen) {
      return;
    }
    this.seen = sequence;
    setBoardReadPosition(this.conversationId, this.boardId, sequence);
  }

  async publish(): Promise<void> {
    if (!this.canPost || !connection.ready) {
      return;
    }
    const message = this.draft;
    this.posting = true;
    this.postError = '';
    try {
      const response = await connection.send({ type: 'subagent_board_post', conversationId: this.conversationId, boardId: this.boardId, message });
      if (!response.success) {
        throw new Error(response.error ?? 'Could not post to this board.');
      }
      const data = response.data;
      if (!isObject(data) || !('post' in data) || !isPost(data.post, this.boardId)) {
        throw new Error('Post not confirmed. Check the board before trying again.');
      }
      this.receive(data.post);
      if (this.draft === message) {
        this.draft = '';
      }
    } catch (error) {
      this.postError = isConnectionLossError(error) ? 'Connection lost. Check the board before posting again.' : error instanceof Error ? error.message : String(error);
    } finally {
      this.posting = false;
    }
  }
}

/** One root's directory, independent of which child conversation (if any) is open. */
export class TeamBoards {
  teams = $state.raw<ReadonlyArray<TeamBoard>>([]);
  selectedId = $state<string | null>(null);

  constructor(private readonly conversationId: string) {}

  get current(): TeamBoard | undefined {
    return this.teams.find((team) => team.boardId === this.selectedId) ?? this.teams[0];
  }

  get unread(): number {
    return this.teams.reduce((total, board) => total + board.unread, 0);
  }

  reconcile(boards: ReadonlyArray<SubagentBoard>): void {
    const ordered = [...boards].sort((a, b) => a.parentPath.join('/').localeCompare(b.parentPath.join('/')));
    this.teams = ordered.map((board) => {
      const existing = this.teams.find((team) => team.boardId === board.boardId);
      if (!existing) {
        return new TeamBoard(this.conversationId, board);
      }
      existing.update(board);
      return existing;
    });
  }

  receive(post: SubagentBoardPost): void {
    this.teams.find((team) => team.boardId === post.boardId)?.receive(post);
  }
}
