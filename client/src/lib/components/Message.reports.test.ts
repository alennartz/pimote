// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import Message from './Message.svelte';

let component: ReturnType<typeof mount>;

async function render(data: unknown, isError = false) {
  const toolName = 'pimote_static_host';
  const args = { slug: 'plot', title: 'Latency' };
  component = mount(Message, {
    target: document.body,
    props: {
      message: { role: 'assistant', content: [{ type: 'tool_call', toolName, args, toolCallId: 'tc' }] },
      toolExecutions: { tc: { name: toolName, args, status: 'completed', partialResult: '', data, isError } },
    },
  });
  await tick();
}

afterEach(async () => {
  await unmount(component);
});

it('shows the resolved report in a collapsible sandbox with a full-page link', async () => {
  await render({ inlineReport: 'plot-2', title: 'Latency' });
  const frame = document.querySelector('iframe');
  expect(frame?.title).toBe('Latency');
  expect(frame?.getAttribute('src')).toBe('/s/plot-2/');
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(document.querySelector('a[href="/s/plot-2/"]')?.getAttribute('target')).toBe('_blank');
  const toggle = document.querySelector<HTMLButtonElement>('button[aria-expanded="true"]');
  toggle?.click();
  await tick();
  expect(frame?.hidden).toBe(true);
  toggle?.click();
  await tick();
  expect(frame?.hidden).toBe(false);
});

it.each([
  { data: { url: '/s/plot/' }, failed: false },
  { data: { inlineReport: '../settings' }, failed: false },
  { data: { inlineReport: 'plot' }, failed: true },
])('does not embed ordinary, malformed or failed results: %o', async ({ data, failed }) => {
  await render(data, failed);
  expect(document.querySelector('iframe')).toBeNull();
});
