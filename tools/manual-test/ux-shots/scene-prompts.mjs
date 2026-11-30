import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Keep the human prompt in the transcript. Only the mock provider sees its script.
export default function scenePrompts(pi) {
  pi.on('before_provider_request', async ({ payload }, ctx) => {
    if (ctx.model?.provider !== 'mock' || ctx.model.id !== 'mock') {
      return;
    }
    const messages = payload.messages;
    const index = messages.findLastIndex((message) => message.role === 'user');
    if (index < 0) {
      return;
    }
    const { content } = messages[index];
    const text =
      typeof content === 'string'
        ? content
        : content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('');
    let fixture;
    try {
      fixture = JSON.parse(await readFile(join(ctx.cwd, '.ux-prompts.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        return;
      }
      throw error;
    }
    if (text !== fixture.prompt) {
      return;
    }
    return { ...payload, messages: messages.with(index, { ...messages[index], content: [{ type: 'text', text: fixture.script }] }) };
  });
}
