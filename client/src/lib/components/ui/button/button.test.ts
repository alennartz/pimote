// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import Button from './button.svelte';

let component: ReturnType<typeof mount> | undefined;

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
});

it.each(['/conversations/conversation-id', '../resource?q=1#part', 'https://example.com/report?q=1#part', '//example.com/report', 'mailto:user@example.com'])(
  'preserves the button link destination %s',
  async (href) => {
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(Button, { target, props: { href } });
    await tick();

    expect(target.querySelector('a')?.getAttribute('href')).toBe(href);
  },
);

it('removes the destination when the link is disabled', async () => {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(Button, { target, props: { href: 'https://example.com/report', disabled: true } });
  await tick();

  expect(target.querySelector('a')?.getAttribute('href')).toBeNull();
});
