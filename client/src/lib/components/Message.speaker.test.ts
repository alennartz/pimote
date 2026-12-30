// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { AgentPath, ConversationMember, PimoteAgentMessage } from '@pimote/shared';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import Message from './Message.svelte';

const mounted: Array<ReturnType<typeof mount>> = [];

// Node's built-in localStorage shadows jsdom's and works only with
// --localstorage-file, so the store gets a Map-backed storage of its own.
function createMockStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
  };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', createMockStorage());
  userIdentity.setName('');
});

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function render(message: PimoteAgentMessage, props: { agentPath?: AgentPath; showUsernames?: boolean; members?: Array<ConversationMember> } = {}): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(mount(Message, { target, props: { message, ...props } }));
  await tick();
  return target;
}

function speakerChips(target: HTMLElement, leading: 'bot' | 'user'): Array<HTMLElement> {
  return [...target.querySelectorAll<HTMLElement>(`[data-agent-leading="${leading}"]`)];
}

describe('Message speaker chips', () => {
  it('labels an attributed user row in shared chat', async () => {
    const target = await render({ role: 'user', username: 'Ren', content: [{ type: 'text', text: 'status?' }] }, { showUsernames: true });

    const chips = speakerChips(target, 'user');
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent?.trim()).toBe('Ren');
  });

  it.each(['user', 'assistant'])('renders Agent posts inline with a named bot and rich text even in a %s transcript row', async (role) => {
    const author: ConversationMember = { kind: 'agent', id: 'agent-iris', name: 'Iris', handle: 'iris' };
    const target = await render({ role, author, content: [{ type: 'text', text: '**Approved**' }] });
    expect(speakerChips(target, 'bot')[0]?.textContent?.trim()).toBe('Iris');
    expect(speakerChips(target, 'user')).toHaveLength(0);
    expect(target.querySelector('strong')?.textContent).toBe('Approved');
  });

  it('keeps human attribution after other users disconnect and highlights only actual addresses', async () => {
    const author: ConversationMember = { kind: 'human', id: 'Ren', name: 'Ren', handle: 'ren' };
    const iris: ConversationMember = { kind: 'agent', id: 'agent-iris', name: 'Iris', handle: 'iris' };
    const text = 'Hello @Iris, @ren here. See `@iris` or me@iris or @iris/test.\n> quoted @iris\n@iris?';
    const target = await render({ role: 'user', author, content: [{ type: 'text', text }] }, { members: [author, iris] });
    expect(speakerChips(target, 'user')[0]?.textContent?.trim()).toBe('Ren');
    expect(target.querySelector('.user-text')?.textContent).toBe(text);
    expect([...target.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['@Iris', '@iris']);
  });

  it('keeps the plain user avatar on an unattributed row even if the device has a name', async () => {
    userIdentity.setName('alenna');
    const target = await render({ role: 'user', content: [{ type: 'text', text: 'status?' }] }, { showUsernames: true });

    expect(speakerChips(target, 'user')).toHaveLength(0);
    expect(target.querySelector('.user-icon')).not.toBeNull();
  });
});
