// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ToolCall from './ToolCall.svelte';
import { ensureHljs } from '$lib/code-highlight.js';

let destroy: (() => void) | undefined;

afterEach(() => {
  destroy?.();
  destroy = undefined;
});

describe('bash tool visualization', () => {
  it('renders the command as bash-highlighted code in the top section', async () => {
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
      },
    });
    destroy = () => unmount(component);

    target.querySelector<HTMLButtonElement>('button')?.click();
    await tick();

    const code = target.querySelector('pre > code');
    expect(code).not.toBeNull();
    const copyButton = target.querySelector<HTMLButtonElement>('button[aria-label="Copy command"]');
    expect(copyButton).not.toBeNull();
    expect(copyButton?.classList.contains('copy-button')).toBe(true);
    expect(copyButton?.textContent).toBe('');
    expect(copyButton?.querySelector('.lucide-copy')).not.toBeNull();
    expect(code?.textContent).toBe(String.raw`printf "hello\n" && git status --short`);
    expect(code?.innerHTML).toContain('hljs-');
  });
});
