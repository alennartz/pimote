// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import Message from './Message.svelte';

let component: ReturnType<typeof mount>;

async function render(data: unknown, isError = false) {
  const toolName = 'pimote_render';
  component = mount(Message, {
    target: document.body,
    props: {
      message: { role: 'assistant', content: [{ type: 'tool_call', toolName, args: data, toolCallId: 'tc' }] },
      toolExecutions: { tc: { name: toolName, args: data, status: 'completed', partialResult: '', data, isError } },
    },
  });
  await tick();
}

afterEach(async () => {
  await unmount(component);
});

const trend = {
  type: 'line',
  title: 'Latency',
  unit: 'ms',
  items: [
    { label: 'Mon', value: 24 },
    { label: 'Tue', value: 18 },
  ],
};

it('lets readers select a point and switch to exact values in the transcript', async () => {
  await render(trend);
  const figure = document.querySelector('figure');
  expect(figure?.textContent).toContain('18 ms');
  figure?.querySelector<HTMLButtonElement>('[aria-label="Mon: 24 ms"]')?.click();
  await tick();
  expect(figure?.querySelector('strong')?.textContent).toBe('24 ms');
  Array.from(figure?.querySelectorAll('button') ?? [])
    .find((button) => button.textContent === 'Values')
    ?.click();
  await tick();
  expect(Array.from(document.querySelectorAll('figure dd'), (cell) => cell.textContent)).toEqual(['24 ms', '18 ms']);
});

it('renders metric text literally, even when it contains markup', async () => {
  await render({ type: 'metrics', title: 'Release', items: [{ label: 'Checks', value: '<img src=x>', delta: '+2' }] });
  expect(document.querySelector('figure')?.textContent).toContain('<img src=x>');
  expect(document.querySelector('figure img, iframe')).toBeNull();
});

it('shows signed bar values and supports collapsing the chart', async () => {
  await render({
    type: 'bar',
    title: 'Change',
    unit: '%',
    items: [
      { label: 'Build', value: -10 },
      { label: 'Test', value: 5 },
    ],
  });
  expect(document.querySelector('figure')?.textContent).toContain('-10%');
  document.querySelector<HTMLButtonElement>('figcaption button')?.click();
  await tick();
  expect(document.querySelector('figure')?.textContent?.trim()).toBe('Change');
});

it.each([
  { data: { ...trend, type: 'html' }, failed: false },
  { data: { ...trend, items: [{ label: 'Mon', value: 'one' }] }, failed: false },
  { data: trend, failed: true },
])('skips invalid or failed visuals: %o', async ({ data, failed }) => {
  await render(data, failed);
  expect(document.querySelector('figure, iframe')).toBeNull();
});
