<script module lang="ts">
  import { resolveAppViewportHeight } from '#lib/app-viewport.js';

  export function fitKeyboard(node: HTMLElement) {
    const viewport = window.visualViewport;
    if (!viewport) return;
    function fit() {
      node.style.setProperty('--visible-height', resolveAppViewportHeight(window));
      node.style.setProperty('--visible-top', `${viewport?.offsetTop ?? 0}px`);
    }
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return {
      destroy() {
        viewport.removeEventListener('resize', fit);
        viewport.removeEventListener('scroll', fit);
      },
    };
  }
  export interface Choice {
    value: string;
    label: string;
    hint?: string;
    kind?: 'stack' | 'shared';
    inherited?: boolean;
  }

  export function shortRef(ref: string): string {
    return /^(?:[\da-f]{40}|[\da-f]{64})$/.test(ref) ? ref.slice(0, 9) : ref;
  }
</script>

<script lang="ts">
  import { Dialog } from 'bits-ui';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import Link from '@lucide/svelte/icons/link';
  import X from '@lucide/svelte/icons/x';

  let {
    label,
    value,
    choices,
    onChoose,
    checkout = false,
  }: {
    label: string;
    value: string;
    choices: Choice[];
    onChoose: (value: string) => void;
    checkout?: boolean;
  } = $props();

  let open = $state(false);
  let search = $state('');
  let trigger: HTMLButtonElement | null = $state(null);
  let options: HTMLDivElement;
  let filter = $state<HTMLInputElement>();
  const selected = $derived(choices.find((item) => item.value === value));
  const caption = $derived((checkout && selected?.kind !== 'shared' ? 'Worktree · ' : '') + (selected?.label ?? 'Choose…'));
  const visible = $derived(choices.filter((item) => item.label.toLowerCase().includes(search.trim().toLowerCase())));
  const firstBranch = $derived(checkout ? visible.find((item) => item.kind !== 'shared') : undefined);

  function anchor(picker: HTMLElement) {
    function place() {
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const above = rect.top - 16;
      const below = window.innerHeight - rect.bottom - 16;
      const flip = below < Math.min(320, picker.scrollHeight) && above > below;
      picker.style.setProperty('--height', `${Math.min(320, flip ? above : below)}px`);
      picker.style.setProperty('--left', `${Math.max(12, Math.min(rect.right - picker.offsetWidth, window.innerWidth - picker.offsetWidth - 12))}px`);
      picker.style.setProperty('--top', flip ? 'auto' : `${rect.bottom + 4}px`);
      picker.style.setProperty('--bottom', flip ? `${window.innerHeight - rect.top + 4}px` : 'auto');
    }
    place();
    window.addEventListener('resize', place);
    return { destroy: () => window.removeEventListener('resize', place) };
  }

  function focusSelection(event: Event) {
    event.preventDefault();
    const selectedOption = options.querySelector<HTMLButtonElement>('[aria-pressed=true]');
    const target = window.innerWidth >= 768 && filter ? filter : (selectedOption ?? options.querySelector('button'));
    target?.focus({ preventScroll: true });
    selectedOption?.scrollIntoView({ block: 'nearest' });
  }

  function navigate(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Enter' && event.target === filter) {
      event.preventDefault();
      options.querySelector('button')?.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const buttons = [...options.querySelectorAll('button')];
    if (!buttons.length) return;
    const index = buttons.findIndex((button) => button === event.target);
    const step = event.key === 'ArrowUp' ? -1 : 1;
    buttons[index < 0 ? (step > 0 ? 0 : buttons.length - 1) : (index + step + buttons.length) % buttons.length].focus();
  }
</script>

{#snippet symbol(kind?: Choice['kind'])}
  {#if kind === 'shared'}<Link />{:else if kind === 'stack'}<GitFork />{:else}<GitBranch class="branch" />{/if}
{/snippet}

<Dialog.Root bind:open onOpenChange={() => (search = '')}>
  <Dialog.Trigger bind:ref={trigger} type="button" aria-label="{label}: {caption}">
    {#snippet child({ props })}
      <button {...props} class="checkout-field" class:checkout>
        {@render symbol(selected?.kind)}<span>{caption}</span><ChevronDown class="down" />
      </button>
    {/snippet}
  </Dialog.Trigger>
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-[61] max-md:bg-black/25 max-md:backdrop-blur-[4px]" />
    <Dialog.Content aria-label={label} onkeydown={navigate} onOpenAutoFocus={focusSelection}>
      {#snippet child({ props })}
        <div {...props} class="picker" use:anchor use:fitKeyboard>
          <header>
            <h3>{label}</h3>
            <button type="button" aria-label="Close choices" onclick={() => (open = false)}><X /></button>
          </header>
          {#if choices.length > 10}
            <input bind:this={filter} bind:value={search} type="search" placeholder="Filter choices" aria-label="Filter choices" oninput={() => (options.scrollTop = 0)} />
          {/if}
          <div class="options" bind:this={options}>
            {#each visible as item (item.value)}
              {#if item === firstBranch}<h4>Worktree from</h4>{/if}
              <button
                type="button"
                aria-pressed={item.value === value}
                onclick={() => {
                  open = false;
                  onChoose(item.value);
                }}
              >
                {@render symbol(item.kind)}
                <span>
                  {item.label}{#if item.inherited}
                    <em>Inherited</em>{/if}{#if item.hint}<small>{item.hint}</small>{/if}
                </span>
                {#if item.value === value}<Check class="check" />{/if}
              </button>
            {:else}
              <p>No matching choices.</p>
            {/each}
          </div>
        </div>
      {/snippet}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<style>
  button {
    display: flex;
    align-items: center;
    min-height: 32px;
    text-align: left;
    font-weight: 400;
    cursor: pointer;
    border-radius: 5px;
    overflow-wrap: anywhere;
  }
  button:hover,
  .checkout-field[aria-expanded='true'] {
    background: color-mix(in srgb, var(--foreground) 8%, transparent);
  }
  button:focus-visible {
    outline: 1px solid var(--muted-foreground);
    outline-offset: -2px;
  }
  button :global(svg) {
    flex: none;
    color: var(--muted-foreground);
    width: 14px;
    height: 14px;
  }
  .checkout-field {
    min-width: 0;
    padding: 4px 6px;
    gap: 6px;
    font-size: 13px;
    line-height: 20px;
    justify-self: end;
    justify-content: flex-end;
  }
  .checkout-field:not(.checkout) {
    width: 100%;
    justify-content: start;
    min-height: 33px;
    font-size: 14px;
  }
  .checkout-field:not(.checkout) :global(.down) {
    margin-left: auto;
  }
  .checkout-field :global(svg:first-child) {
    color: var(--checkout-icon, var(--muted-foreground));
  }
  .picker {
    position: fixed;
    z-index: 62;
    top: var(--top);
    bottom: var(--bottom);
    left: var(--left);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    outline: none;
    background: var(--popover);
    color: var(--foreground);
    border: 1px solid var(--border);
    border-radius: 7px;
    width: min(292px, 100%);
    max-height: var(--height, 320px);
    box-shadow:
      0 8px 28px var(--shadow-color),
      0 2px 6px color-mix(in srgb, var(--shadow-color) 67%, transparent);
  }
  header {
    display: none;
  }
  input {
    padding: 6px 12px;
    font-size: 14px;
    line-height: 1.45;
    min-height: 37px;
    border-bottom: 1px solid var(--border);
    outline: none;
  }
  input:focus {
    border-color: var(--muted-foreground);
  }
  .options {
    padding: 4px;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  h4,
  p {
    font-size: 12px;
    line-height: 18px;
    font-weight: 500;
    padding: 7px 8px 3px;
  }
  h4,
  p,
  small,
  em,
  input::placeholder {
    color: var(--muted-foreground);
  }
  button + h4 {
    border-top: 1px solid var(--border);
    margin-top: 4px;
  }
  .options button {
    width: 100%;
    gap: 9px;
    font-size: 13px;
    line-height: 18px;
    padding: 5px 8px;
    border-radius: 3px;
  }
  .options button :global(svg) {
    width: 15px;
    height: 15px;
  }
  button[aria-pressed='true'] {
    color: var(--primary);
    background: color-mix(in srgb, var(--primary) 6%, transparent);
  }
  em {
    margin-left: 8px;
    font-size: 12px;
    font-style: normal;
  }
  small {
    display: block;
    margin-top: 2px;
    font-size: 12px;
    line-height: 17px;
  }
  .options button :global(.check) {
    margin-left: auto;
    color: var(--primary);
  }
  @media (width < 768px) {
    .checkout-field,
    .checkout-field:not(.checkout) {
      justify-content: flex-end;
      min-height: 44px;
      padding: 4px 0 4px 4px;
      font-size: 14px;
    }
    .checkout-field:not(.checkout) :global(.down) {
      margin-left: 0;
    }
    .picker {
      inset: auto 0 max(0px, 100% - var(--visible-top, 0px) - var(--visible-height, 100dvh));
      max-height: calc(0.85 * var(--visible-height, 100dvh));
      width: 100%;
      border-radius: 10px 10px 0 0;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex: none;
      min-height: 49px;
      border-bottom: 1px solid var(--border);
      padding: 0 5px 0 16px;
    }
    header button {
      min-height: 44px;
      width: 44px;
      justify-content: center;
    }
    h3 {
      font-size: 16px;
      letter-spacing: -0.035em;
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    input {
      padding-inline: 16px;
      font-size: 16px;
      min-height: 45px;
    }
    .options {
      padding: 3px 4px max(8px, env(safe-area-inset-bottom));
    }
    h4 {
      padding-inline: 12px;
    }
    .options button {
      min-height: 44px;
      font-size: 14px;
      padding: 6px 12px;
    }
    small {
      font-size: 13px;
    }
    .picker button :global(svg) {
      width: 16px;
      height: 16px;
    }
  }
  @media (width <= 380px) {
    .checkout {
      font-size: 13px;
      text-align: right;
      gap: 4px;
    }
    .checkout :global(.branch) {
      display: none;
    }
  }
</style>
