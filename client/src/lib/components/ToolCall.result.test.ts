// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ToolCall from './ToolCall.svelte';

let destroy: (() => void) | undefined;

afterEach(() => {
  destroy?.();
  destroy = undefined;
  vi.unstubAllGlobals();
});

it('links directly to a dispatched Manager session without expanding the tool call', async () => {
  const target = document.createElement('div');
  const component = mount(ToolCall, {
    target,
    props: {
      content: { type: 'tool_call', toolName: 'pimote_ask_manager', toolCallId: 'request', args: { message: 'Find the release session.' } },
      completed: true,
      data: { sessionId: 'manager-1' },
    },
  });
  destroy = () => unmount(component);
  await tick();
  expect(target.querySelector('a')?.getAttribute('href')).toBe('/sessions/manager-1');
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
            { answer: 'South', votes: [{ username: 'Alex', note: 'Less traffic' }, { username: 'Jo' }] },
            { answer: 'Ferry', votes: [{ username: 'Sam', note: 'No toll' }] },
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
    expect(choices?.[0]?.textContent).toMatch(/South\s+2 votes/);
    expect(choices?.[1]?.textContent).toMatch(/Ferry\s+1 vote/);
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

    expect(target.querySelector('.tool-content [data-state]')?.getAttribute('data-state')).toBe('capped');
  });

  it('offers copy on the arguments and result sections', async () => {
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

    expect(target.querySelectorAll('.output-copy-btn').length).toBe(2);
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

  it('keeps arguments and result sections for text-only read calls', async () => {
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: { type: 'tool_call', toolName: 'read', toolCallId: 'read-text', args: { path: 'notes.txt' } },
        result: 'Text file contents',
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('.tool-header')?.click();
    await tick();

    expect(target.querySelectorAll('.tool-content .tool-section-label')).toHaveLength(0);
    expect(target.querySelector('.tool-content')?.textContent).toContain('notes.txt');
    expect(target.querySelector('.tool-content')?.textContent).toContain('Text file contents');
    expect(target.querySelector('.tool-image-indicator')).toBeNull();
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
});
