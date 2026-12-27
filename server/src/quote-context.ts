import type { UserMessage } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { replyForModel } from '../../shared/dist/index.js';

function projectContent(content: UserMessage['content']): UserMessage['content'] {
  if (typeof content === 'string') {
    // Pi prepends the author to string messages, but gives it a separate block for arrays.
    const author = /^<author name="[^"<>]*"\/>\n\n/.exec(content)?.[0] ?? '';
    return author + replyForModel(content.slice(author.length));
  }
  return content.map((block) => (block.type === 'text' ? { ...block, text: replyForModel(block.text) } : block));
}

// Replacing messages in `context` would cause Pi to collapse intervening system deltas.
export const quoteContext: ExtensionFactory = (pi) => {
  pi.on('context_with_system', ({ messages }) => ({
    messages: messages.map((message) => (message.role === 'user' ? { ...message, content: projectContent(message.content) } : message)),
  }));
};
