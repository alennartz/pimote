// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, expect, it } from 'vitest';
import TextBlock from '../../components/TextBlock.svelte';

let component: ReturnType<typeof mount> | undefined;

async function close() {
  if (component) {
    await unmount(component);
  }
  component = undefined;
}

afterEach(close);

function render(source: string, options: { streaming?: boolean; interactionKey?: string } = {}) {
  const text = fromStore(writable(source));
  const streaming = fromStore(writable(options.streaming ?? false));
  component = mount(TextBlock, {
    target: document.body,
    props: {
      rich: true,
      interactionKey: options.interactionKey,
      get text() {
        return text.current;
      },
      get streaming() {
        return streaming.current;
      },
    },
  });
  flushSync();
  return (suffix: string, stillStreaming: boolean) => {
    text.current += suffix;
    streaming.current = stillStreaming;
    flushSync();
  };
}

function click(name: string) {
  const control = Array.from(document.querySelectorAll<HTMLElement>('label, button')).find((node) => (node.ariaLabel ?? node.textContent?.trim()) === name);
  expect(control, name).toBeDefined();
  control!.click();
  flushSync();
}

const fence = (source: string) => '```interactive\n' + source + '\n```';
const review = fence('done = check("Review")\ntext("Reviewed: {done}")');

it('activates only a closed recipe and preserves edits as more Markdown streams around it', () => {
  const append = render('**First**\n\n' + review.slice(0, -3), { streaming: true });
  expect(document.querySelector('input')).toBeNull();
  append('```\n\n*Then*\n\n', true);
  click('Review');
  append(review, false);
  expect(document.body.textContent).toMatch(/First.*Reviewed: Yes.*Then.*Reviewed: No/s);
  expect(document.querySelector('em')?.textContent).toBe('Then');
  expect(document.querySelector('pre')).toBeNull();
});

it('leaves invalid and unclosed recipes as source, even after a valid control declaration', () => {
  const invalid = fence('x = check("First")\nunknown(x)');
  const append = render(invalid + '\n\n' + review.slice(0, -3), { streaming: true });
  append('', false);
  expect(document.querySelector('input')).toBeNull();
  const code = Array.from(document.querySelectorAll('pre code'), (node) => node.textContent);
  expect(code).toEqual([expect.stringContaining('unknown(x)'), expect.stringContaining('check("Review")')]);
});

it('remembers edits only for the same transcript row and fence, until reset', async () => {
  const pair = review + '\n\n' + review;
  const append = render(pair, { interactionKey: 'first' });
  click('Review');
  append('\n\nUpdated.', false);
  expect(document.body.textContent).toMatch(/Reviewed: Yes.*Reviewed: No.*Updated/s);
  await close();
  render(pair, { interactionKey: 'other' });
  expect(document.body.textContent).toMatch(/Reviewed: No.*Reviewed: No/s);
  await close();
  render(pair, { interactionKey: 'first' });
  expect(document.body.textContent).toMatch(/Reviewed: Yes.*Reviewed: No/s);
  click('Reset');
  await close();
  render(pair, { interactionKey: 'first' });
  expect(document.body.textContent).toMatch(/Reviewed: No.*Reviewed: No/s);
});

it('keeps newly eligible work on hold until explicitly approved, even when it returns', () => {
  render(
    fence(`plans = pick(["Unlist", "Retire"], initial: "all", custom: false)
    tasks = [
      {id: "hide", label: "Hide theme", paths: ["Unlist", "Retire"]},
      {id: "delete", label: "Delete theme", paths: ["Retire"]}
    ]
    shared = filter(tasks, containsAll(paths, plans))
    start = pick(shared, "Start now", initial: "all")
    reply("Start", start)
    reply("Hold", except(tasks, start))`),
  );
  const held = 'Start: Hide theme\nHold: Delete theme';
  expect(document.body.textContent).toContain(held);
  click('Unlist');
  expect(document.body.textContent).toContain(held);
  click('Delete theme');
  expect(document.body.textContent).toContain('Start: Hide theme, Delete theme\nHold: None');
  click('Unlist');
  click('Unlist');
  expect(document.body.textContent).toContain(held);
});

it('keeps a personal priority and an explicit removal when earlier filtering temporarily empties the source', () => {
  render(
    fence(`scope = pick(["Reconnect", "Search"], initial: "all", custom: false)
    priorities = order(scope.label)
    reply("Priorities", priorities)`),
  );
  const field = document.querySelector<HTMLInputElement>('[aria-label="New item"]')!;
  field.value = 'Draft recovery';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  click('Add');
  click('Remove Search');
  click('Reconnect');
  click('Search');
  expect(document.body.textContent).toContain('Priorities: Draft recovery');
  click('Reconnect');
  click('Search');
  expect(document.body.textContent).toContain('Priorities: Draft recovery, Reconnect');
  expect(document.querySelector('[aria-label="Remove Search"]')).toBeNull();
});

it('preserves the identity of similarly named choices and the actual slider step in a reply', () => {
  render(
    fence(`target = pick([{id:"src/a.ts", label:"a.ts", detail:"Source"}, {id:"test/a.ts", label:"a.ts", detail:"Test"}], max:1)
    size = range(0,10,3,"Size", step:2)
    reply("File", target)
    reply("Size", size)`),
  );
  document.querySelectorAll<HTMLInputElement>('input[type=radio]')[1].click();
  flushSync();
  expect(document.body.textContent).toContain('File: a.ts [test/a.ts]\nSize: 4');
  expect(document.querySelector<HTMLInputElement>('input[type=range]')?.value).toBe('4');
});

it('leaves oversized expanded comparisons as readable source', () => {
  render(fence(`active = check("Enabled")\na = [${Array(100).fill('0').join(',')}]\ncompare(a,"One",a,"Two",a,"Three",a,"Four",a)`));
  expect(document.querySelector('pre code')?.textContent).toContain('compare(');
});

it('leaves excess large comparisons as source but still renders a small control after them', () => {
  const large = fence(`active = check("Enabled")\na = [${Array(100).fill('0').join(',')}]\ncompare(a,"One",a,"Two",a,"Three",a)`);
  render((large + '\n\n').repeat(7) + review);
  expect(document.querySelectorAll('pre code')).toHaveLength(1);
  click('Review');
  expect(document.body.textContent).toContain('Reviewed: Yes');
});

it('lets the reader expose a duplicate delivery in a timeline after six earlier interactive blocks', () => {
  const append = render((review + '\n\n').repeat(6), { streaming: true });
  append(
    fence(`events = [
      {id: "a", label: "Send", time: 0, text: "OK", intent: "A", deliberate: true},
      {id: "retry", label: "Retry", time: 4, text: "OK", intent: "A"}
    ]
    taps = [{id: "b", label: "Send again", time: 3, text: "OK", intent: "B", deliberate: true}]
    trace = splice(events, taps)
    window = range(1, 10, 5, "Window", unit: "s")
    expected = filter(trace, deliberate)
    compare(expected.intent, "By text", unique(trace, text, window).intent, "By ID", unique(trace, intent).intent)`),
    false,
  );
  expect(document.body.textContent).toMatch(/By text\s*A\s*Match/);
  click('Insert Send again at 3s');
  expect(document.body.textContent).toMatch(/By text\s*A\s*Mismatch/);
  const slider = document.querySelector<HTMLInputElement>('input[type="range"]')!;
  slider.value = '4';
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  expect(document.body.textContent).toMatch(/Expected\s*A\s*B/);
  expect(document.body.textContent).toMatch(/By text\s*A\s*A\s*Mismatch/);
  expect(document.body.textContent).toMatch(/By ID\s*A\s*B\s*Match/);
});
