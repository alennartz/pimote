// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ComponentProps } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import type { PimoteAgentMessage, PimoteCodemodeCall, PimoteMessageContent, PimoteSubagentPresentation } from '@pimote/shared';
import { ensureHljs } from '#lib/code-highlight.js';
import { StubResizeObserver } from '../../test/dom-fixtures.js';
import Message from './Message.svelte';
import type { MessageToolExecution } from './Message.svelte';

const parentId = 'script-1';
const script = 'const config = await tools.read({ path: "config.json" });\ntext(config);';
const mounted: Array<ReturnType<typeof mount>> = [];

type Props = ComponentProps<typeof Message>;

type Transcript = Pick<Props, 'message' | 'toolExecutions' | 'streaming'>;

function assistant(block: Partial<Extract<PimoteMessageContent, { type: 'tool_call' }>> = {}): PimoteAgentMessage {
  return { role: 'assistant', content: [{ type: 'tool_call', toolName: 'codemode', toolCallId: parentId, args: { code: script }, ...block }] };
}

function execution(codemodeCalls: ReadonlyArray<PimoteCodemodeCall>, fields: Partial<MessageToolExecution> = {}) {
  return { [parentId]: { name: 'codemode', args: { code: script }, status: 'running', partialResult: '', codemodeCalls, ...fields } } satisfies Record<
    string,
    MessageToolExecution
  >;
}

function liveCall(name: string, argsPreview: string, details: NonNullable<PimoteCodemodeCall['details']>) {
  return { id: name, name, argsPreview, status: 'ok', details } satisfies PimoteCodemodeCall;
}

async function render(initial: Transcript, options: Pick<Props, 'messageKey' | 'readOnly' | 'subagentRootSessionId'> = {}) {
  const state = writable(initial);
  const current = fromStore(state);
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(
    mount(Message, {
      target,
      props: {
        ...options,
        get message() {
          return current.current.message;
        },
        get streaming() {
          return current.current.streaming;
        },
        get toolExecutions() {
          return current.current.toolExecutions;
        },
      },
    }),
  );
  await tick();
  return {
    target,
    async update(next: Transcript) {
      state.set(next);
      await tick();
    },
  };
}

function toolCalls(target: HTMLElement): HTMLElement {
  const region = [...target.querySelectorAll<HTMLElement>('[role="region"]')].find((entry) => {
    const label = entry.getAttribute('aria-labelledby');
    return label && document.getElementById(label)?.textContent === 'Tool calls';
  });
  expect(region).toBeDefined();
  return region!;
}

function disclosure(target: HTMLElement, label: string): HTMLButtonElement {
  const button = [...target.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent)?.includes(label));
  expect(button).toBeDefined();
  return button!;
}

async function expandCall(target: HTMLElement, label: string): Promise<HTMLElement> {
  const button = disclosure(toolCalls(target), label);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  const panelId = button.getAttribute('aria-controls') ?? '';
  expect(document.getElementById(panelId)?.hidden).toBe(true);
  button.click();
  await tick();
  expect(button.getAttribute('aria-expanded')).toBe('true');
  const panel = document.getElementById(panelId);
  expect(panel?.hidden).toBe(false);
  return panel!;
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
});

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('codemode transcript', () => {
  it.each([
    { isError: false, icon: 'success', label: 'Completed' },
    { isError: true, icon: 'error', label: 'Error' },
  ])('places the $icon icon before the tool name', async ({ isError, icon, label }) => {
    const { target } = await render({
      message: assistant(),
      toolExecutions: execution([], { status: 'completed', isError }),
    });
    const header = disclosure(target, 'codemode');
    const statusIcon = header.querySelector(`svg.tool-icon-${icon}`);
    const name = header.querySelector('.tool-name');
    expect(statusIcon && name && statusIcon.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header.textContent).toContain(label);
  });

  it('keeps the streamed script open through the handoff to running calls', async () => {
    await ensureHljs();
    const scriptStart = 'const config = await tools.read(\n';
    const text = '{"code":' + JSON.stringify(scriptStart).slice(0, -1);
    const { target, update } = await render({
      message: assistant({ args: undefined, text, streaming: true }),
      streaming: true,
      toolExecutions: execution([], { status: 'pending' }),
    });
    const header = disclosure(target, 'codemode');
    expect(header.textContent).toContain('Writing script');
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(target.querySelector('pre code')?.textContent).toBe(scriptStart);
    expect(target.querySelector('pre code')?.innerHTML).toContain('hljs-');
    expect(target.textContent).not.toContain('Tool calls');

    const next = scriptStart + '  { path: "config.json" }\n';
    const draft = '{"code":' + JSON.stringify(next).slice(0, -1);
    await update({ message: assistant({ args: undefined, text: draft, streaming: true }), streaming: true });
    await new Promise(requestAnimationFrame);
    await tick();
    expect(target.querySelector('pre code')?.textContent).toBe(next);
    expect(target.querySelector('.code-gutter')?.textContent).toBe('1\n2\n3');
    expect(target.querySelector('pre code')?.innerHTML).toContain('hljs-string');

    await update({ message: assistant({ args: undefined, text: draft, streaming: false }) });
    expect(target.querySelector('pre code')?.textContent).toBe(next);

    const call = { ...liveCall('read', 'config.json', { args: { path: 'config.json' } }), status: 'running' } as const;
    await update({ message: assistant(), toolExecutions: execution([call]) });

    expect(disclosure(target, 'codemode').textContent).toContain('Running');
    expect(target.querySelector('pre code')?.textContent).toBe(script);
    expect(target.querySelector('pre code')?.innerHTML).toContain('hljs-');
    expect(target.textContent).toContain('1 running');
    expect(disclosure(toolCalls(target), 'config.json').getAttribute('aria-expanded')).toBe('false');
  });

  it('replaces the output snapshot of an open live call without folding it', async () => {
    vi.useFakeTimers();
    const args = { path: 'inventory.txt' };
    const call = { ...liveCall('read', args.path, { args, result: 'First snapshot' }), status: 'running' } as const;
    const message = assistant();
    const { target, update } = await render({ message, toolExecutions: execution([call]) });
    expect(target.textContent).not.toContain('First snapshot');
    const panel = await expandCall(target, args.path);
    expect(panel.textContent).toContain('First snapshot');

    await update({ message, toolExecutions: execution([{ ...call, details: { args, result: 'New snapshot' } }]) });
    await vi.runOnlyPendingTimersAsync();
    await tick();
    expect(panel.textContent).toContain('New snapshot');
    expect(panel.textContent).not.toContain('First snapshot');

    await update({ message, toolExecutions: execution([{ ...call, status: 'ok', durationMs: 38, details: { args, result: 'Settled output' } }]) });
    const button = disclosure(toolCalls(target), args.path);
    expect(button.textContent).toContain('38 ms');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(panel.textContent).toContain('Settled output');

    button.click();
    await tick();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(panel.hidden).toBe(true);
  });

  it('renders the edit diff, write preview, bash output, and read image in open rows', async () => {
    await ensureHljs();
    const imageUrl = `/i/${'a'.repeat(64)}`;
    const calls = [
      liveCall('edit', 'notes.txt', { args: { path: 'notes.txt', edits: [{ oldText: 'Old title', newText: 'New title' }] } }),
      liveCall('write', 'README.md', { args: { path: 'README.md', content: '# Build guide' } }),
      liveCall('bash', 'printf green', { args: { command: 'printf green' }, result: '\u001b[32mgreen\u001b[0m' }),
      liveCall('read', 'chart.png', { args: { path: 'chart.png' }, images: [{ url: imageUrl, mimeType: 'image/png' }] }),
    ];
    const { target } = await render({ message: assistant(), toolExecutions: execution(calls) });
    expect(target.textContent).not.toContain('Old title');
    expect(target.querySelector('img')).toBeNull();

    const edit = await expandCall(target, 'notes.txt');
    expect(edit.querySelector('pre code')?.textContent).toBe('- Old title\n+ New title');

    const write = await expandCall(target, 'README.md');
    await vi.waitFor(() => expect(write.querySelector('h1')?.textContent).toBe('Build guide'));
    expect(write.querySelector('button[aria-label="Copy file contents"]')).not.toBeNull();

    const bash = await expandCall(target, 'printf green');
    expect(bash.querySelector('pre code')?.textContent).toBe('printf green');
    expect(bash.querySelector('button[aria-label="Copy command"]')).not.toBeNull();
    expect(bash.textContent).not.toContain('\u001b');
    expect([...bash.querySelectorAll('pre span')].some((span) => span.textContent === 'green' && span.getAttribute('style')?.includes('color:'))).toBe(true);

    const read = await expandCall(target, 'chart.png');
    expect(read.querySelector('img[alt="Image read by agent 1"]')?.getAttribute('src')).toBe(imageUrl);
  });

  it('shows images from a nested non-read tool with its text result', async () => {
    const imageUrl = `/i/${'d'.repeat(64)}`;
    const call = liveCall('ssh_read', 'remote.png', { args: { path: 'remote.png' }, result: 'Remote output', images: [{ url: imageUrl, mimeType: 'image/png' }] });
    const { target } = await render({ message: assistant(), toolExecutions: execution([call]) }, { readOnly: true });
    const details = await expandCall(target, 'remote.png');
    expect(details.querySelector('img')?.getAttribute('src')).toBe(imageUrl);
    expect(details.textContent).toContain('Remote output');
  });

  it('shows static saved summaries before the final text and images', async () => {
    const calls: Array<PimoteCodemodeCall> = Array.from({ length: 24 }, (_, i) => ({
      id: `read-${i}`,
      name: 'read',
      argsPreview: `packages/pkg${i}/package.json`,
      status: i === 1 ? 'error' : i === 2 ? 'cancelled' : 'ok',
      durationMs: 38 + i,
    }));
    const finalText = '{"build":"vite build"}';
    const imageUrl = `/i/${'b'.repeat(64)}`;
    const { target } = await render(
      {
        message: assistant(),
        toolExecutions: execution([liveCall('read', 'unrelated.txt', { args: {}, result: 'Private call output' })], {
          status: 'completed',
          durationMs: 400,
          codemodeCallsByMessageKey: { saved: calls },
          result: `Script completed\nWall time 0.4 seconds\nOutput:\n\n${finalText}`,
          data: { log: 'Private call output' },
          images: [{ url: imageUrl, mimeType: 'image/png' }],
        }),
      },
      { messageKey: 'saved' },
    );

    expect(disclosure(target, 'codemode').textContent).toContain('Completed · 0.4 s');
    const list = toolCalls(target);
    expect(list.getAttribute('tabindex')).toBe('0');
    expect(list.textContent).toContain('packages/pkg23/package.json');
    expect(list.textContent).toContain('Error');
    expect(list.textContent).toContain('Cancelled');
    expect(target.textContent).toContain('1–5 of 24 calls');
    expect(list.querySelector('button')).toBeNull();
    expect(target.textContent).not.toContain('Private call output');
    expect(target.textContent).not.toContain('unrelated.txt');

    const source = target.querySelector('pre code');
    expect(source?.textContent).toBe(script);
    expect(source!.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const output = [...target.querySelectorAll('pre')].find((block) => block.textContent === finalText);
    expect(output).toBeDefined();
    expect(list.compareDocumentPosition(output!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(target.textContent).toContain('Final output');
    const image = target.querySelector('img[alt="Codemode output image 1"]');
    expect(image?.getAttribute('src')).toBe(imageUrl);
    expect(list.compareDocumentPosition(image!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(target.textContent).not.toContain('Wall time');

    disclosure(target, 'codemode').click();
    await tick();
    expect(target.querySelector('img[alt="Codemode output image 1"]')?.getAttribute('src')).toBe(imageUrl);
    expect(target.textContent).not.toContain('Final output');
    expect(target.textContent).not.toContain(finalText);
    expect(target.textContent).not.toContain(script);
    expect(target.textContent).not.toContain('packages/pkg23/package.json');
  });

  it('keeps script error text and copies it without the transport heading', async () => {
    const output = '  Parsed one response\n\nScript error:\nWorker stopped\n';
    const { target } = await render({
      message: assistant(),
      toolExecutions: execution([{ id: 'await-1', name: 'await', argsPreview: 'worker', status: 'error' }], {
        status: 'completed',
        isError: true,
        result: `Script failed\nWall time 1.4 seconds\nOutput:\n\n${output}`,
      }),
    });
    expect([...target.querySelectorAll('pre')].some((block) => block.textContent === output)).toBe(true);
    expect(target.textContent).not.toContain('Wall time');

    const writeText = vi.fn();
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      target.querySelector<HTMLButtonElement>('button[aria-label="Copy output"]')!.click();
      await tick();
      expect(writeText).toHaveBeenCalledWith(output);
    } finally {
      if (clipboard) {
        Object.defineProperty(navigator, 'clipboard', clipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('does not expose tool data as final output for an image-only script', async () => {
    const { target } = await render({
      message: assistant(),
      toolExecutions: execution([{ id: 'read-1', name: 'read', argsPreview: 'chart.png', status: 'ok' }], {
        status: 'completed',
        partialResult: 'Stale partial output',
        result: 'Script completed\nWall time 0.4 seconds\nOutput:\n',
        data: { log: 'Private call output' },
        images: [{ url: `/i/${'c'.repeat(64)}`, mimeType: 'image/png' }],
      }),
    });
    expect(disclosure(target, 'codemode').textContent).toContain('Completed');
    expect(target.textContent).toContain('Final output');
    expect(target.querySelector('img[alt="Codemode output image 1"]')).not.toBeNull();
    expect(target.textContent).not.toContain('Private call output');
    expect(target.textContent).not.toContain('Stale partial output');
    expect(target.textContent).not.toContain('Wall time');
  });

  it.each([false, true])('uses the normal subagent summary and body with readOnly=%s', async (readOnly) => {
    const presentation: PimoteSubagentPresentation = {
      kind: 'send',
      state: 'complete',
      path: ['worker'],
      data: {
        operation: 'send',
        parameters: { to: 'parent', target: [], message: 'Review ready.', expectResponse: true },
        result: { phase: 'complete', response: 'Received.' },
      },
    };
    const call = { ...liveCall('send', '{"to":"parent"}', { args: {}, result: 'Raw operation result', presentation }), durationMs: 38 };
    const { target } = await render({ message: assistant(), toolExecutions: execution([call]) }, { subagentRootSessionId: 'root-session', readOnly });
    const list = toolCalls(target);
    expect(list.textContent).toContain('Root');
    expect(list.textContent).toContain('Review ready.');
    expect(list.textContent).toContain('replied');
    expect(list.textContent).toContain('38 ms');
    expect(list.textContent).not.toContain(call.argsPreview);
    expect(list.textContent).not.toContain('Received.');
    expect(!!list.querySelector('button[aria-label="Open root session"]')).toBe(!readOnly);

    const panel = await expandCall(target, 'send · Root');
    expect(panel.textContent).toContain('Review ready.');
    expect(panel.textContent).toContain('Received.');
    expect(panel.textContent).not.toContain('Raw operation result');
    expect(list.querySelectorAll('button[aria-expanded]')).toHaveLength(1);
  });

  it('keeps a nested call open when its subagent summary arrives', async () => {
    const message = assistant();
    const call = { ...liveCall('send', '{"to":"parent"}', { args: { to: 'parent' }, result: 'Raw operation result' }), status: 'running' } as const;
    const presentation: PimoteSubagentPresentation = {
      kind: 'send',
      state: 'active',
      path: ['worker'],
      data: {
        operation: 'send',
        parameters: { to: 'parent', target: [], message: 'Can you review this?', expectResponse: true },
        result: { phase: 'waiting' },
      },
    };
    const { target, update } = await render({ message, toolExecutions: execution([call]) });
    const rawPanel = await expandCall(target, call.argsPreview);
    expect(rawPanel.textContent).toContain('Raw operation result');

    const presented = { ...call, details: { ...call.details, presentation } };
    await update({ message, toolExecutions: execution([presented]) });
    const list = toolCalls(target);
    expect(disclosure(list, 'send · Root').getAttribute('aria-expanded')).toBe('true');
    expect(list.textContent).toContain('waiting…');
    expect(list.textContent).not.toContain('Raw operation result');

    await update({ message, toolExecutions: execution([{ ...presented, status: 'cancelled' }]) });
    expect(list.textContent).toContain('aborted');
    expect(list.textContent).not.toContain('waiting…');
  });
});
