import { contentText } from '@earendil-works/pi-ai';
import type { ToolCall } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { replyForModel } from '../../shared/dist/index.js';
import { readChatPost, rewoundPostIds } from './conversation-chat-posts.js';

interface Row {
  entryId: string;
  label: string;
  text: string;
  role?: 'user';
}

interface RecapSource {
  entryId: string;
  label: string;
}

function field(value: unknown, ...names: ReadonlyArray<string>): string | object | undefined {
  for (const name of names) {
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    value = Object.getOwnPropertyDescriptor(value, name)?.value;
  }
  return typeof value === 'string' || (value !== null && typeof value === 'object') ? value : undefined;
}

function items(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function agentName(value: unknown): string {
  if (Array.isArray(value)) {
    return value.filter((part: unknown) => typeof part === 'string').join('/') || 'parent';
  }
  return typeof value === 'string' ? value : 'agent';
}

type Add = (label: string, text: unknown, role?: 'user') => void;

function answers(outcome: unknown, add: Add): void {
  const kind = field(outcome, 'kind');
  if (kind === 'solo') {
    add('Answer', field(outcome, 'answer'));
    add('Answer note', field(outcome, 'note'));
  } else if (kind === 'shared') {
    for (const choice of items(field(outcome, 'choices'))) {
      const votes = items(field(choice, 'votes'));
      const names = votes.map((vote) => field(vote, 'username')).filter((name): name is string => typeof name === 'string');
      add(`Answer (${names.length} ${names.length === 1 ? 'vote' : 'votes'}: ${names.join(', ')})`, field(choice, 'answer'));
      for (const vote of votes) {
        add(`Note from ${agentName(field(vote, 'username'))}`, field(vote, 'note'));
      }
    }
  } else if (kind === 'cancelled') {
    add('Answer', 'Cancelled');
  }
}

function tasks(agents: unknown, add: Add) {
  for (const item of items(agents)) {
    add(`Task for ${agentName(field(item, 'id'))}`, field(item, 'task'));
  }
}

type Report = (status: unknown) => void;

function subagentNotices(entry: Extract<SessionEntry, { type: 'custom_message' }>, add: Add, report: Report) {
  for (const post of items(field(entry.details, 'boardPosts'))) {
    add(`Board post from ${agentName(field(post, 'author'))}`, field(post, 'message'));
  }
  for (const card of items(field(entry.details, 'subagent'))) {
    const data = field(card, 'data');
    const params = field(data, 'parameters');
    const operation = field(data, 'operation');
    if (operation === 'completion') {
      report(field(data, 'result'));
    }
    if (operation === 'message_received') {
      add(`From ${agentName(field(params, 'from'))}`, field(params, 'message'));
    }
    if (operation === 'resurrect') {
      tasks(field(params, 'agents'), add);
    }
  }
}

function questionText(title: string, args?: ToolCall['arguments'], answer?: string): string {
  const options = items(args?.options)
    .map((option) => field(option, 'label'))
    .filter((label): label is string => typeof label === 'string');
  return [title, answer, options.length ? `Options: ${options.join(', ')}` : undefined].filter(Boolean).join('\n');
}

function toolCall(name: string, args: ToolCall['arguments'], add: Add) {
  switch (name) {
    case 'ask_user':
      if (typeof args.title === 'string') {
        add('Question', questionText(args.title, args));
      }
      break;
    case 'board_post':
      add('Board post', args.message);
      break;
    case 'send':
      add(`To ${agentName(args.to)}`, args.message);
      break;
    case 'respond':
      add('Reply', args.message);
      break;
    case 'fork':
      tasks([args], add);
      break;
    case 'subagent':
    case 'resurrect':
      tasks(args.agents, add);
      break;
  }
}

type Message = Extract<SessionEntry, { type: 'message' }>['message'];

function toolResult(msg: Extract<Message, { role: 'toolResult' }>, args: ToolCall['arguments'] | undefined, add: Add, report: Report) {
  if (msg.isError) {
    return;
  }
  const question = field(msg.details, 'question');
  const title = field(question, 'title');
  const outcome = field(question, 'outcome');
  const kind = field(outcome, 'kind');
  if (typeof title === 'string' && (kind === 'solo' || kind === 'shared' || kind === 'cancelled')) {
    const lines: Array<string> = [];
    answers(outcome, (label, value) => {
      if (typeof value === 'string') {
        lines.push(`${label}: ${value}`);
      }
    });
    add('Question', questionText(title, args, lines.join('\n')));
  } else if (msg.toolName === 'ask_user') {
    const answer = contentText(msg.content);
    if (typeof args?.title === 'string') {
      add('Question', questionText(args.title, args, `Answer: ${answer}`));
    } else {
      add('Answer', answer);
    }
  }
  const result = field(msg.details, 'subagent', 'data', 'result');
  if (msg.toolName === 'send') {
    add(`From ${agentName(args?.to)}`, field(result, 'response') ?? field(msg.details, 'response'));
  }
  if (msg.toolName === 'wait' || msg.toolName === 'await_agents' || msg.toolName === 'teardown') {
    for (const status of items(field(result, 'statuses') ?? field(result, 'affectedAgents') ?? field(msg.details, 'agents'))) {
      report(status);
    }
  }
}

/** Select only parent-visible conversation fields, never arbitrary tool arguments or nested histories. */
export function selectRecapConversation(branch: ReadonlyArray<SessionEntry>, anchor: number) {
  const before: Array<Row> = [];
  const after: Array<Row> = [];
  const posts = rewoundPostIds(branch);
  const reports = new Set<string>();
  const notices = new Set<string>();
  const calls = new Map<string, { entryId: string; args: ToolCall['arguments'] }>();
  const nativePosts = new Map<string, string>();
  const answeredAt = new Map<string, number>();
  for (const [index, entry] of branch.entries()) {
    if (entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'ask_user' && !entry.message.isError) {
      answeredAt.set(entry.message.toolCallId, index);
    }
    if (entry.type === 'message' && entry.message.role === 'user' && entry.submission) {
      nativePosts.set(entry.submission.id, entry.id);
    }
  }
  for (const [index, entry] of branch.entries()) {
    const rows = index <= anchor ? before : after;
    let sourceId = entry.id;
    const add: Add = (label, value, role) => {
      if (typeof value === 'string' && value.trim()) {
        rows.push({ entryId: sourceId, label, text: value.trim(), role });
      }
    };
    const report: Report = (item) => {
      const agent = agentName(field(item, 'path') ?? field(item, 'id'));
      const value = field(item, 'output') ?? field(item, 'error');
      if (typeof value !== 'string') {
        return;
      }
      const key = JSON.stringify([agent, value]);
      if (!reports.has(key)) {
        add(`Report from ${agent}`, value);
      }
      reports.add(key);
    };
    if (entry.type === 'custom') {
      const post = readChatPost(entry);
      if (post && !posts.has(post.submission.id)) {
        sourceId = nativePosts.get(post.submission.id) ?? entry.id;
        add(`User ${post.submission.username}`, post.message, 'user');
        posts.add(post.submission.id);
      }
    } else if (entry.type === 'custom_message' && entry.customType === 'subagents') {
      const noticeId = field(entry.details, 'subagentNoticeId');
      if (typeof noticeId === 'string') {
        if (notices.has(noticeId)) {
          continue;
        }
        notices.add(noticeId);
      }
      subagentNotices(entry, add, report);
    } else if (entry.type === 'message') {
      const msg = entry.message;
      if (msg.role === 'user') {
        if (!entry.submission || !posts.has(entry.submission.id)) {
          add(entry.submission ? `User ${entry.submission.username}` : 'User', contentText(msg.content), 'user');
        }
      } else if (msg.role === 'assistant') {
        for (const block of msg.content) {
          if (block.type === 'text') {
            add('Assistant', block.text);
          }
          if (
            block.type === 'toolCall' &&
            ['ask_user', 'board_post', 'send', 'respond', 'fork', 'subagent', 'resurrect', 'wait', 'await_agents', 'teardown'].includes(block.name)
          ) {
            const args = block.arguments;
            calls.set(block.id, { entryId: entry.id, args });
            const answerIndex = answeredAt.get(block.id);
            if (answerIndex === undefined || index <= anchor !== answerIndex <= anchor) {
              toolCall(block.name, args, add);
            }
          }
        }
      } else if (msg.role === 'toolResult') {
        const call = calls.get(msg.toolCallId);
        sourceId = call?.entryId ?? sourceId;
        toolResult(msg, call?.args, add, report);
      }
    }
  }
  return { before, after };
}

function recent(rows: ReadonlyArray<Row>, maxChars: number, cited: boolean) {
  const selected: Array<{ source: RecapSource; line: string }> = [];
  let remaining = maxChars;
  let clipped = false;
  for (let index = rows.length - 1; index >= 0; index--) {
    const { entryId, label, text: sourceText, role } = rows[index];
    const text = role === 'user' ? replyForModel(sourceText) : sourceText;
    const prefix = `${cited ? `[S${index + 1}] ` : ''}${label}: `;
    if (remaining <= prefix.length + 2) {
      break;
    }
    const limit = remaining - prefix.length - 1;
    clipped ||= text.length > limit;
    const line = prefix + (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
    selected.push({ source: { entryId, label: `${label}: ${sourceText}`.slice(0, 80) }, line });
    remaining -= line.length + 1;
  }
  return { selected: selected.reverse(), remaining, firstNumber: rows.length - selected.length + 1, partial: clipped || selected.length < rows.length };
}

/** Budget the update first. Use the remaining space for up to 10k estimated tokens of background. */
export function recapTranscript(rows: ReturnType<typeof selectRecapConversation>, tokenBudget: number) {
  const update = recent(rows.after, tokenBudget * 4, true);
  const background = recent(rows.before, Math.min(40_000, update.remaining), false);
  const sources = new Map(update.selected.map(({ source }, i) => [update.firstNumber + i, source]));
  return {
    background: background.selected.map(({ line }) => line).join('\n'),
    update: update.selected.map(({ line }) => line).join('\n'),
    sources,
    partial: update.partial,
  };
}
