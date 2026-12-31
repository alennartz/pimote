// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ToolCall from './ToolCall.svelte';
import { ensureHljs } from '#lib/code-highlight.js';

let destroy: (() => void) | undefined;

afterEach(() => {
  destroy?.();
  destroy = undefined;
  vi.unstubAllGlobals();
});

it('links directly to a dispatched Manager conversation without expanding the tool call', async () => {
  const target = document.createElement('div');
  const component = mount(ToolCall, {
    target,
    props: {
      content: { type: 'tool_call', toolName: 'pimote_ask_manager', toolCallId: 'request', args: { message: 'Find the release conversation.' } },
      completed: true,
      data: { conversationId: 'manager-1' },
    },
  });
  destroy = () => unmount(component);
  await tick();
  expect(target.querySelector('a')?.getAttribute('href')).toBe('/conversations/manager-1');
});

describe('question results', () => {
  it('keeps the question and legacy answer visible, with choices behind an optional disclosure', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_call',
          toolName: 'ask_user',
          toolCallId: 'lunch',
          args: { title: 'Where should we go for lunch?', options: [{ label: 'Tacos' }, { label: 'Ramen', description: 'Sit down for a bowl' }] },
        },
        result: '2. Ramen — Sit down for a bowl',
      },
    });
    destroy = () => unmount(component);
    await tick();

    const question = target.querySelector('[role="group"]');
    expect(question?.textContent).toContain('Where should we go for lunch?');
    const disclosure = question?.querySelector('details');
    expect(disclosure?.open).toBe(false);
    expect(disclosure?.querySelector('summary')?.textContent?.replaceAll(/\s+/g, ' ')).toContain('2 options');
    expect(disclosure?.textContent).toContain('Sit down for a bowl');
    const result = question?.querySelector('[aria-label="Answer"]');
    expect(result?.textContent).toContain('Ramen');
    expect(result?.textContent).not.toContain('Sit down for a bowl');
    expect(result?.closest('details')).toBeNull();
  });

  it('renders text-only shared results as votes, keeping custom answers and notes', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_call',
          toolName: 'ask_user',
          toolCallId: 'lunch',
          args: { title: 'Lunch?', options: [{ label: 'Ramen', description: 'Sit down for a bowl' }] },
        },
        result: JSON.stringify({
          result: [
            { choice: 'Tacos', count: 1, votes: [{ username: 'Sam' }] },
            { choice: '1. Ramen — Sit down for a bowl', optionIndex: 0, count: 2, votes: [{ username: 'Jo', annotation: 'Nearby' }, { username: 'Alex' }] },
          ],
        }),
      },
    });
    destroy = () => unmount(component);
    await tick();

    const choices = target.querySelectorAll('[aria-label="Voting results"] > li');
    expect(choices[0]?.textContent).toMatch(/Ramen.*Jo.*Nearby.*Alex/s);
    expect(choices[0]?.textContent).not.toContain('Sit down');
    expect(choices[1]?.textContent).toMatch(/Tacos.*Sam/s);
    expect(target.textContent).not.toContain('"result"');
  });

  it('shows the live question without implying it has been answered', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'ask_user', toolCallId: 'live-question', args: { title: 'Pick a route', options: [{ label: 'South' }] } },
        inProgress: true,
      },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.querySelector('[role="group"]')?.textContent).toContain('Pick a route');
    expect(target.textContent).toContain('Awaiting answer');
    expect(target.querySelector('[aria-label="Answer"]')).toBeNull();
  });
  it.each(['tool_call', 'tool_result'] as const)('shows final votes and notes inline for a %s', async (type) => {
    const target = document.createElement('div');
    const data = {
      question: {
        title: 'Pick a route',
        outcome: {
          kind: 'shared',
          choices: [
            { answer: 'Ferry', votes: [{ username: 'Sam', note: 'No toll' }] },
            { answer: 'South', votes: [{ username: 'Alex', note: 'Less traffic' }, { username: 'Jo' }] },
          ],
        },
      },
    };
    const component = mount(ToolCall, {
      target,
      props:
        type === 'tool_result'
          ? { content: { type, toolName: 'select_route', toolCallId: 'route', result: 'Raw result', data } }
          : { content: { type, toolName: 'select_route', toolCallId: 'route' }, completed: true, result: 'Raw result', data },
    });
    destroy = () => unmount(component);
    await tick();

    const question = target.querySelector('[role="group"]');
    const titleId = question?.getAttribute('aria-labelledby') ?? '';
    expect(target.querySelector(`[id="${titleId}"]`)?.textContent).toBe('Pick a route');
    const choices = question?.querySelectorAll('[aria-label="Voting results"] > li');
    expect(choices?.[0]?.textContent).toContain('South');
    expect(choices?.[1]?.textContent).toContain('Ferry');
    expect(question?.textContent).not.toMatch(/\d+\s+votes?\b/);
    const southVoters = [...(choices?.[0]?.querySelectorAll('[aria-label="Voters"] > li') ?? [])];
    const ferryVoters = [...(choices?.[1]?.querySelectorAll('[aria-label="Voters"] > li') ?? [])];
    expect(southVoters.map((voter) => voter.textContent.trim())).toEqual(['Alex Less traffic', 'Jo']);
    expect(ferryVoters.map((voter) => voter.textContent.trim())).toEqual(['Sam No toll']);
    expect(target.textContent).not.toContain('Raw result');
  });

  it.each([
    [{ kind: 'solo', answer: 'South', note: 'Less traffic' }, /South\s+Less traffic/],
    [{ kind: 'cancelled' }, /No answer/],
  ])('shows a settled question without a tally for %j', async (outcome, answerText) => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_result',
          toolName: 'ask_user',
          toolCallId: 'route',
          data: { question: { title: 'Pick a route', outcome } },
        },
      },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.textContent).toMatch(answerText);
    expect(target.querySelector('[aria-label="Voting results"]')).toBeNull();
  });
});

describe('tool results', () => {
  it('keeps a long single-line result bounded', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_result',
          toolName: 'codemode',
          toolCallId: 'codemode-result-1',
          result: 'A'.repeat(10_000),
        },
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    expect(target.querySelector('.tool-content [data-state]')?.getAttribute('data-state')).toBe('clamped');
  });

  it('labels and offers copy for structured input and plain output', async () => {
    await ensureHljs();
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_result',
          toolName: 'grep',
          toolCallId: 'copy-wiring-1',
          args: { pattern: 'x' },
          result: 'done',
        },
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    expect(target.querySelector('.tool-content')?.textContent).toMatch(/Input[\s\S]*pattern[\s\S]*Output\s*done/);
    expect(target.querySelector('pre code')?.innerHTML).toContain('hljs-');
    expect(target.querySelectorAll('pre code')).toHaveLength(1);
    expect(target.querySelector('[aria-label="Copy input"]')).not.toBeNull();
    expect(target.querySelector('[aria-label="Copy output"]')).not.toBeNull();
  });

  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'])('renders live read output for %s', async (mimeType) => {
    const target = document.createElement('div');
    const note = `Read image file [${mimeType}]`;
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-live', args: { path: 'image' } },
        result: note,
        data: { type: 'image', data: 'AQIDBA==', mimeType, note },
      },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.querySelector<HTMLImageElement>('.tool-content img')?.getAttribute('src')).toBe(`data:${mimeType};base64,AQIDBA==`);
    expect(target.querySelector('.tool-image-indicator')?.nextElementSibling).toBe(target.querySelector('.tool-name'));
    expect(target.querySelector('.tool-content')?.textContent?.trim()).toBe('');
    expect(target.querySelector('.tool-content .tool-section-label')).toBeNull();
    expect(target.querySelector('.tool-image-caption')).toBeNull();
  });

  it('renders a content-addressed read image from tool result data', async () => {
    const target = document.createElement('div');
    const url = `/i/${'a'.repeat(64)}`;
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-ref', args: { path: 'image' } },
        result: 'Read image file [image/png]',
        data: { type: 'image', url, mimeType: 'image/png' },
      },
    });
    destroy = () => unmount(component);
    await tick();
    expect(target.querySelector<HTMLImageElement>('.tool-content img')?.getAttribute('src')).toBe(url);
  });

  it('renders replayed read images from the tool result projection', async () => {
    const target = document.createElement('div');
    const note = 'Read image file [image/png]';
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-replay', args: { path: 'image' } },
        result: note,
        images: [{ data: 'AQIDBA==', mimeType: 'image/png' }],
      },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.querySelector<HTMLImageElement>('.tool-content img')?.getAttribute('src')).toBe('data:image/png;base64,AQIDBA==');
    expect(target.querySelector('.tool-image-indicator')?.nextElementSibling).toBe(target.querySelector('.tool-name'));
    expect(target.querySelector('.tool-content')?.textContent?.trim()).toBe('');
    expect(target.querySelector('.tool-content .tool-section-label')).toBeNull();
    expect(target.querySelector('.tool-image-caption')).toBeNull();
  });

  it.each(['call', 'result'] as const)('renders text and images from a non-read tool %s', async (kind) => {
    const target = document.createElement('div');
    const url = `/i/${'b'.repeat(64)}`;
    const image = { url, mimeType: 'image/png' };
    const component = mount(ToolCall, {
      target,
      props:
        kind === 'call'
          ? { content: { type: 'tool_call', toolName: 'ssh_read', toolCallId: 'remote-image', args: { path: 'remote.png' } }, result: 'Remote output', images: [image] }
          : { content: { type: 'tool_result', toolName: 'ssh_read', toolCallId: 'remote-image', result: 'Remote output', images: [image] } },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe(url);
    expect(target.textContent).toContain('Remote output');
  });

  it('does not show stale partial output instead of a completed structured result', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'ssh_read', toolCallId: 'structured', args: {} },
        completed: true,
        partialResult: 'Stale partial output',
        data: { answer: 42 },
      },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.textContent).toContain('42');
    expect(target.textContent).not.toContain('Stale partial output');
    expect(target.textContent).not.toMatch(/Input|Output|\{\s*\}/);
    expect(target.textContent).toContain('completed');
  });

  it('renders an image-only result from a non-read tool', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_result', toolName: 'ssh_read', toolCallId: 'remote-image', images: [{ data: 'AQIDBA==', mimeType: 'image/png' }] },
      },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe('data:image/png;base64,AQIDBA==');
  });

  it('keeps a settled read image open when it scrolls out of view', async () => {
    let emit: ((entries: ReadonlyArray<IntersectionObserverEntry>) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: ReadonlyArray<IntersectionObserverEntry>) => void) {
          emit = callback;
        }
        observe() {}
        disconnect() {}
      },
    );

    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-image-stay', args: { path: 'chart.png' } },
        result: 'Read image file [image/png]',
        images: [{ data: 'AQIDBA==', mimeType: 'image/png' }],
      },
    });
    destroy = () => unmount(component);
    await tick();
    expect(target.querySelector('.tool-content img')).not.toBeNull();

    // The reader scrolled the settled block out of view: the image stays open.
    emit?.([{ isIntersecting: true } as IntersectionObserverEntry]);
    emit?.([{ isIntersecting: false } as IntersectionObserverEntry]);
    await tick();
    expect(target.querySelector('.tool-content img')).not.toBeNull();

    // The reader can still fold it.
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector('.tool-content')).toBeNull();
  });

  it('highlights a read by its path without repeating the path or null bounds', async () => {
    await ensureHljs();
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-text', args: { path: 'main.py', offset: null, limit: null } },
        result: 'print("hello")',
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await vi.waitFor(() => expect(target.querySelector('pre code')?.innerHTML).toContain('hljs-'));
    expect(target.querySelector('.tool-content')?.textContent?.trim()).toBe('print("hello")');
    expect(target.querySelector('[aria-label^="Copy"]')).toBeNull();
  });

  it('shows read bounds with rendered markdown', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_result', toolName: 'read', toolCallId: 'read-md', args: { path: 'notes.md', offset: 8, limit: 1 }, result: '# Agenda' },
      },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await vi.waitFor(() => expect(target.querySelector('h1')?.textContent).toBe('Agenda'));
    expect(target.textContent).toContain('Offset 8 · Limit 1');
  });

  it.each([
    ['read', { path: 'foo.md' }],
    ['write', { path: 'foo.md', content: 'Hello' }],
    ['edit', { path: 'foo.md', edits: [{ oldText: 'old', newText: 'new' }] }],
  ] as const)('shows a %s failure as plain text without offering to copy the error', async (toolName, args) => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_result', toolName, toolCallId: 'failed-file', args, isError: true, result: '# Permission denied' },
      },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector('.tool-content')?.textContent).toContain('# Permission denied');
    expect(target.querySelectorAll('.tool-content button[aria-label^="Copy"]')).toHaveLength(toolName === 'write' ? 1 : 0);
  });

  it.each([
    ['write', { path: 'foo.txt', content: 'new' }, 'Successfully wrote to foo.txt'],
    ['edit', { path: 'foo.txt', edits: [{ oldText: 'old', newText: 'new' }] }, 'Successfully replaced 1 block(s) in foo.txt.'],
  ] as const)('hides a routine %s confirmation but keeps the preview', async (toolName, args, result) => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: { content: { type: 'tool_result', toolName, toolCallId: 'changed-file', args, result } },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.textContent).not.toContain(result);
    expect(target.textContent).toContain('new');
  });

  it('highlights formatted JSON in Codemode without losing the original text on copy', async () => {
    await ensureHljs();
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const target = document.createElement('div');
    const json = '[{"status":"ready"}]';
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_result', toolName: 'codemode', toolCallId: 'json', result: `Script completed\nWall time 1.1 seconds\nOutput:\n\n${json}` },
      },
    });
    destroy = () => unmount(component);
    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();
    expect(target.querySelector('pre code')?.textContent).toBe(JSON.stringify(JSON.parse(json), null, 2));
    expect(target.querySelector('pre code')?.innerHTML).toContain('hljs-');
    expect(target.querySelector('.tool-content')?.textContent).not.toContain('Output');
    target.querySelector<HTMLButtonElement>('[aria-label="Copy output"]')!.click();
    expect(writeText).toHaveBeenCalledWith(json);
  });

  it('opens a read result image in the full-screen viewer', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-viewer', args: { path: 'image.png' } },
        result: 'Read image file [image/png]',
        images: [{ data: 'AQIDBA==', mimeType: 'image/png' }],
      },
    });
    destroy = () => unmount(component);
    await tick();

    target.querySelector<HTMLButtonElement>('.tool-image-body [aria-label="Open image full screen"]')?.click();
    await tick();

    expect(target.querySelector('.image-viewer-overlay .image-viewer-image')?.getAttribute('src')).toBe('data:image/png;base64,AQIDBA==');
  });

  it('renders ANSI colors in agent bash results and escapes markup', async () => {
    const target = document.createElement('div');
    const result = '\u001b[31mred\u001b[0m <img src=x onerror=alert(1)>';
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'bash', toolCallId: 'bash-ansi', args: { command: 'printf red' } },
        result,
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    const pre = target.querySelector('.tool-content pre.bounded-output-text');
    const colored = pre?.querySelector('span[style*="color"]');
    expect(colored?.textContent).toBe('red');
    expect(colored?.getAttribute('style')).toContain('color:');
    expect(pre?.innerHTML).toContain('&lt;img src=x');
    expect(target.querySelector('.tool-content img')).toBeNull();
  });

  it('renders an empty generic tool call as a static non-expandable row', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'update_steps', toolCallId: 'empty-1', args: {} },
        completed: true,
      },
    });
    destroy = () => unmount(component);
    await tick();

    expect(target.querySelector('button[aria-expanded]')).toBeNull();
    expect(target.querySelector('.tool-chevron')).toBeNull();
    expect(target.querySelector('.tool-header-static')?.textContent).toContain('update_steps');
    expect(target.querySelector('.tool-content')).toBeNull();
  });

  it('renders live raw args and output passed separately for an unrecognized tool', async () => {
    await ensureHljs();
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'manage_task', toolCallId: 'live-raw-1' },
        args: { Action: 'list' },
        completed: true,
        result: JSON.stringify({ tasks: [] }, null, 2),
      },
    });
    destroy = () => unmount(component);

    const header = target.querySelector<HTMLButtonElement>('button.tool-header');
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    header?.click();
    await tick();

    expect(target.querySelector('.tool-content')?.textContent).toMatch(/Input[\s\S]*"Action":\s*"list"[\s\S]*Output[\s\S]*"tasks":\s*\[\]/);
  });
});
