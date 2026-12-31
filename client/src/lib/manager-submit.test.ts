import { describe, expect, it, vi } from 'vitest';
import { submitManagerMessage } from './manager-composer.js';
import type { ManagerSubmitPorts } from './manager-composer.js';

function makePorts(overrides: Partial<ManagerSubmitPorts> = {}): ManagerSubmitPorts {
  return {
    openManagerConversation: vi.fn(async () => ({ success: true, conversationId: 'manager-new' })),
    sendMessage: vi.fn(async () => true),
    switchToConversation: vi.fn(),
    ...overrides,
  };
}

const openNewInput = { viewed: undefined, viewedIsManager: false, managerRoot: '/srv/manager', text: '  hello  ' };
const continueInput = { ...openNewInput, viewed: { conversationId: 'manager-1' }, viewedIsManager: true };

describe('submitManagerMessage — open-new', () => {
  it('opens a new Manager conversation and sends the trimmed text without overriding navigation', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(true);

    expect(ports.openManagerConversation).toHaveBeenCalledWith('/srv/manager');
    expect(ports.sendMessage).toHaveBeenCalledWith('manager-new', 'hello');
    expect(ports.switchToConversation).not.toHaveBeenCalled();
  });

  it('selects the opened conversation and reports the rejection when the send is refused', async () => {
    const ports = makePorts({ sendMessage: vi.fn(async () => false) });

    // The draft is preserved (false), and the opened conversation is on screen so a
    // retry continues it instead of opening a duplicate.
    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(false);
    expect(ports.switchToConversation).toHaveBeenCalledWith('manager-new');
  });

  it('does not send or select a conversation when the open is refused', async () => {
    const ports = makePorts({ openManagerConversation: vi.fn(async () => ({ success: false, error: 'conversation_open_cancelled' })) });

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(false);
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.switchToConversation).not.toHaveBeenCalled();
  });

  it('ignores a placeholder conversation id from the open', async () => {
    const ports = makePorts({ openManagerConversation: vi.fn(async () => ({ success: true, conversationId: 'pending-1' })) });

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(false);
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.switchToConversation).not.toHaveBeenCalled();
  });
});

describe('submitManagerMessage — continue', () => {
  it('sends to the viewed Manager conversation without opening a new one', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage(continueInput, ports)).resolves.toBe(true);

    expect(ports.sendMessage).toHaveBeenCalledWith('manager-1', 'hello');
    expect(ports.openManagerConversation).not.toHaveBeenCalled();
    expect(ports.switchToConversation).not.toHaveBeenCalled();
  });

  it('reports the rejection when a send to the viewed conversation is refused', async () => {
    const ports = makePorts({ sendMessage: vi.fn(async () => false) });

    await expect(submitManagerMessage(continueInput, ports)).resolves.toBe(false);
    expect(ports.openManagerConversation).not.toHaveBeenCalled();
  });

  it('does not send to a placeholder viewed conversation', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage({ ...continueInput, viewed: { conversationId: 'pending-2' } }, ports)).resolves.toBe(false);
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.openManagerConversation).not.toHaveBeenCalled();
  });
});

describe('submitManagerMessage — re-entry guard', () => {
  it('rejects a second submit while one is in flight', async () => {
    let finishSend!: (sent: boolean) => void;
    const sendResult = new Promise<boolean>((resolve) => {
      finishSend = resolve;
    });
    const ports = makePorts({ sendMessage: vi.fn(() => sendResult) });

    const first = submitManagerMessage(openNewInput, ports);
    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(false);

    expect(ports.openManagerConversation).toHaveBeenCalledTimes(1);
    finishSend(true);
    await expect(first).resolves.toBe(true);
    expect(ports.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('accepts a new submit after the in-flight one settles', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(true);
    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(true);
    expect(ports.openManagerConversation).toHaveBeenCalledTimes(2);
  });
});

describe('submitManagerMessage — input guards', () => {
  it('ignores empty text and a missing manager root without touching any port', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage({ ...openNewInput, text: '   ' }, ports)).resolves.toBe(false);
    await expect(submitManagerMessage({ ...openNewInput, managerRoot: '' }, ports)).resolves.toBe(false);

    expect(ports.openManagerConversation).not.toHaveBeenCalled();
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.switchToConversation).not.toHaveBeenCalled();
  });
});
