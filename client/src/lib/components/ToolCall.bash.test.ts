// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ToolCall from './ToolCall.svelte';
import { ensureHljs } from '#lib/code-highlight.js';

let destroy: (() => void) | undefined;

afterEach(() => {
  destroy?.();
  destroy = undefined;
});

describe('bash tool visualization', () => {
  it('shows the highlighted script and final output with copy controls', async () => {
    await ensureHljs();
    const target = document.createElement('div');
    const component = mount(ToolCall, {
      target,
      props: {
        content: {
          type: 'tool_call',
          toolName: 'bash',
          toolCallId: 'bash-tool-1',
          args: { command: String.raw`printf "hello\n" && git status --short` },
        },
        result: 'hello\n',
      },
    });
    destroy = () => unmount(component);

    const header = target.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(header.textContent).toContain('git status');
    header.click();
    await tick();
    expect(header.textContent).not.toContain('git status');

    const code = target.querySelector('pre > code');
    expect(code).not.toBeNull();
    expect(target.querySelector('.tool-content')?.textContent).toMatch(/printf[\s\S]*hello/);
    expect(target.textContent).not.toMatch(/Script|Final output/);
    expect(target.querySelector('button[aria-label="Copy command"]')).not.toBeNull();
    expect(target.querySelector('button[aria-label="Copy output"]')).not.toBeNull();
    expect(code?.textContent).toBe(String.raw`printf "hello\n" && git status --short`);
    expect(code?.innerHTML).toContain('hljs-');
  });
});
