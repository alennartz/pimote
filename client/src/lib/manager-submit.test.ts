import { describe, expect, it, vi } from 'vitest';
import { submitManagerMessage } from './manager-composer.js';
import type { ManagerSubmitPorts } from './manager-composer.js';

function makePorts(overrides: Partial<ManagerSubmitPorts> = {}): ManagerSubmitPorts {
  return {
    openManagerSession: vi.fn(async () => ({ success: true, sessionId: 'manager-new' })),
    sendMessage: vi.fn(async () => true),
    switchToSession: vi.fn(),
    ...overrides,
  };
}

const openNewInput = { viewed: undefined, viewedIsManager: false, managerRoot: '/srv/manager', text: '  hello  ' };
const continueInput = { ...openNewInput, viewed: { sessionId: 'manager-1' }, viewedIsManager: true };

describe('submitManagerMessage — open-new', () => {
  it('opens a new Manager session, sends the trimmed text, then selects the session', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(true);

    expect(ports.openManagerSession).toHaveBeenCalledWith('/srv/manager');
    expect(ports.sendMessage).toHaveBeenCalledWith('manager-new', 'hello');
    expect(ports.switchToSession).toHaveBeenCalledWith('manager-new');
    expect(vi.mocked(ports.sendMessage).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ports.switchToSession).mock.invocationCallOrder[0]);
  });

  it('selects the opened session and reports the rejection when the send is refused', async () => {
    const ports = makePorts({ sendMessage: vi.fn(async () => false) });

    // The draft is preserved (false), and the opened session is on screen so a
    // retry continues it instead of opening a duplicate.
    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(false);
    expect(ports.switchToSession).toHaveBeenCalledWith('manager-new');
  });

  it('does not send or select a session when the open is refused', async () => {
    const ports = makePorts({ openManagerSession: vi.fn(async () => ({ success: false, error: 'session_open_cancelled' })) });

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(false);
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.switchToSession).not.toHaveBeenCalled();
  });

  it('ignores a placeholder session id from the open', async () => {
    const ports = makePorts({ openManagerSession: vi.fn(async () => ({ success: true, sessionId: 'pending-1' })) });

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(false);
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.switchToSession).not.toHaveBeenCalled();
  });
});

describe('submitManagerMessage — continue', () => {
  it('sends to the viewed Manager session without opening a new one', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage(continueInput, ports)).resolves.toBe(true);

    expect(ports.sendMessage).toHaveBeenCalledWith('manager-1', 'hello');
    expect(ports.openManagerSession).not.toHaveBeenCalled();
    expect(ports.switchToSession).not.toHaveBeenCalled();
  });

  it('reports the rejection when a send to the viewed session is refused', async () => {
    const ports = makePorts({ sendMessage: vi.fn(async () => false) });

    await expect(submitManagerMessage(continueInput, ports)).resolves.toBe(false);
    expect(ports.openManagerSession).not.toHaveBeenCalled();
  });

  it('does not send to a placeholder viewed session', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage({ ...continueInput, viewed: { sessionId: 'pending-2' } }, ports)).resolves.toBe(false);
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.openManagerSession).not.toHaveBeenCalled();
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

    expect(ports.openManagerSession).toHaveBeenCalledTimes(1);
    finishSend(true);
    await expect(first).resolves.toBe(true);
    expect(ports.sendMessage).toHaveBeenCalledTimes(1);
    expect(ports.switchToSession).toHaveBeenCalledTimes(1);
  });

  it('accepts a new submit after the in-flight one settles', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(true);
    await expect(submitManagerMessage(openNewInput, ports)).resolves.toBe(true);
    expect(ports.openManagerSession).toHaveBeenCalledTimes(2);
  });
});

describe('submitManagerMessage — input guards', () => {
  it('ignores empty text and a missing manager root without touching any port', async () => {
    const ports = makePorts();

    await expect(submitManagerMessage({ ...openNewInput, text: '   ' }, ports)).resolves.toBe(false);
    await expect(submitManagerMessage({ ...openNewInput, managerRoot: '' }, ports)).resolves.toBe(false);

    expect(ports.openManagerSession).not.toHaveBeenCalled();
    expect(ports.sendMessage).not.toHaveBeenCalled();
    expect(ports.switchToSession).not.toHaveBeenCalled();
  });
});
