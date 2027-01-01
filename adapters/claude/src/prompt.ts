import type { UUID } from 'node:crypto';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ExternalImage, ExternalPromptContext } from '@pimote/sdk/pimote';

function imageBlock({ mimeType, data }: ExternalImage) {
  if (mimeType !== 'image/jpeg' && mimeType !== 'image/png' && mimeType !== 'image/gif' && mimeType !== 'image/webp') {
    throw new Error('Unsupported Claude image format');
  }
  return { type: 'image', source: { type: 'base64', media_type: mimeType, data } } as const;
}

export function userMessage(
  sessionId: string,
  uuid: UUID,
  text: string,
  images: ReadonlyArray<ExternalImage> = [],
  context: ReadonlyArray<ExternalPromptContext> = [],
  priority?: SDKUserMessage['priority'],
): SDKUserMessage {
  const blocks: Array<{ type: 'text'; text: string } | ReturnType<typeof imageBlock>> = [];
  for (const post of context) {
    blocks.push({ type: 'text', text: `From ${JSON.stringify(post.username)}:\n${post.text}\n` }, ...(post.images ?? []).map(imageBlock));
  }
  if (context.length || text) {
    blocks.push({ type: 'text', text: context.length ? `Current message:\n${text}` : text });
  }
  blocks.push(...images.map(imageBlock));
  return {
    type: 'user',
    uuid,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: { role: 'user', content: context.length || images.length ? blocks : text },
    ...(priority && { priority }),
    // Never let someone else's staged post dispatch a command or expand a file mention.
    client_composed: context.length ? true : undefined,
  };
}
