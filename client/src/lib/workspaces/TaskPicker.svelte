<script module lang="ts">
  export interface Choice {
    value: string;
    label: string;
    hint?: string;
    kind?: 'stack' | 'shared';
    inherited?: boolean;
    heading?: string;
  }

  export function shortRef(ref: string): string {
    return /^(?:[\da-f]{40}|[\da-f]{64})$/.test(ref) ? ref.slice(0, 9) : ref;
  }
</script>

<script lang="ts">
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import Link from '@lucide/svelte/icons/link';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Input } from '#lib/components/ui/input/index.js';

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
  const selected = $derived(choices.find((item) => item.value === value));
  const caption = $derived((checkout && selected?.kind !== 'shared' ? 'Worktree · ' : '') + (selected?.label ?? 'Choose…'));
  const visible = $derived(choices.filter((item) => item.label.toLowerCase().includes(search.trim().toLowerCase())));
</script>

<button
  class="border-input bg-background hover:border-primary flex min-h-11 w-full min-w-0 items-center gap-1 rounded-lg border text-left font-normal {checkout
    ? 'p-2 text-sm'
    : 'px-3 py-2 text-base'}"
  type="button"
  aria-label="{label}: {caption}"
  aria-haspopup="dialog"
  aria-expanded={open}
  onclick={() => {
    search = '';
    open = true;
  }}
>
  <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">{caption}</span>
  <ChevronDown class="text-muted-foreground size-4 shrink-0" />
</button>

<Dialog.Root bind:open>
  <Dialog.Content
    class="flex max-h-[85dvh] flex-col gap-0 overflow-hidden rounded-2xl p-0 max-sm:top-auto max-sm:bottom-0 max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none sm:max-w-md"
  >
    <Dialog.Title class="border-b py-4 pr-14 pl-5 text-lg font-semibold [overflow-wrap:anywhere]">{label}</Dialog.Title>
    {#if choices.length > 10}
      <div class="px-3 pt-3"><Input bind:value={search} class="h-11" type="search" placeholder="Filter choices" aria-label="Filter choices" /></div>
    {/if}
    <div class="overflow-y-auto overscroll-contain p-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
      {#each visible as item (item.value)}
        {#if item.heading}<h3 class="text-muted-foreground px-3 pt-3 pb-1 font-medium">{item.heading}</h3>{/if}
        <button
          class="hover:bg-accent flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-base {item.value === value ? 'text-primary bg-primary/10' : ''}"
          aria-pressed={item.value === value}
          onclick={() => {
            open = false;
            onChoose(item.value);
          }}
        >
          {#if item.kind === 'shared'}<Link class="size-5 shrink-0" />{:else if item.kind === 'stack'}<GitFork class="size-5 shrink-0" />{:else}<GitBranch
              class="size-5 shrink-0"
            />{/if}
          <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {item.label}
            {#if item.inherited}<span class="bg-primary/10 text-primary ml-1 inline-block rounded-md px-2 py-0.5 text-sm font-medium">Inherited</span>{/if}
            {#if item.hint}<span class="text-muted-foreground mt-1 block text-sm">{item.hint}</span>{/if}
          </span>
          {#if item.value === value}<Check class="size-5 shrink-0" />{/if}
        </button>
      {:else}
        <p class="text-muted-foreground p-3">No matching choices.</p>
      {/each}
    </div>
  </Dialog.Content>
</Dialog.Root>
