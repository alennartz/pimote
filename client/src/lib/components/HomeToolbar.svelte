<script lang="ts">
  import { tick } from 'svelte';
  import { formatForDisplay } from '@tanstack/svelte-hotkeys';
  import Apps from '@lucide/svelte/icons/blocks';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import Search from '@lucide/svelte/icons/search';
  import Settings from '@lucide/svelte/icons/settings';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import Terminal from '@lucide/svelte/icons/terminal';
  import X from '@lucide/svelte/icons/x';
  import { getAppName } from '#lib/branding.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import * as Dialog from './ui/dialog/index.js';
  import * as Popover from './ui/popover/index.js';
  import AppTiles from './AppTiles.svelte';

  let {
    search = $bindable(''),
    results,
    managerReady = false,
    showGettingStarted = false,
    busy = false,
    onSubmitManager,
  }: {
    search?: string;
    results?: HTMLElement | null;
    managerReady?: boolean;
    showGettingStarted?: boolean;
    busy?: boolean;
    onSubmitManager?: (value: string) => void;
  } = $props();
  const promptId = $props.id();
  let input: HTMLTextAreaElement;
  let selected = $state.raw<HTMLElement | null>(null);
  let appsOpen = $state(false);
  const placeholder = $derived(showGettingStarted ? 'Search or ask Manager how to get started…' : 'Search or ask Manager…');
  const appName = getAppName();
  const launcherShortcut = formatForDisplay('Mod+K');
  const button =
    'inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:size-10';

  export function focus() {
    if (!isMobileViewport()) input.focus({ preventScroll: true });
  }
  function select(row: HTMLElement | null) {
    selected?.removeAttribute('data-home-selected');
    selected = row;
    if (row) {
      row.setAttribute('data-home-selected', '');
      row.scrollIntoView({ block: 'nearest' });
    }
  }
  $effect(() => {
    void search;
    void placeholder;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
    return () => select(null);
  });
  function clear() {
    select(null);
    search = '';
    focus();
  }
  function send() {
    if (managerReady && !busy && search.trim()) onSubmitManager?.(search);
  }
  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (selected) select(null);
      else if (search) clear();
      else input.blur();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!selected) send();
      else if (results?.contains(selected)) selected.click();
      else select(null);
      return;
    }
    if (!search.trim() || !results || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const rows = Array.from(results.querySelectorAll<HTMLElement>('[data-home-result]:not(:disabled)'));
    if (!rows.length) return;
    event.preventDefault();
    const step = event.key === 'ArrowUp' ? -1 : 1;
    const from = selected ? rows.indexOf(selected) : -1;
    const index = from < 0 ? (step === 1 ? 0 : rows.length - 1) : (from + step + rows.length) % rows.length;
    select(rows[index]);
  }
  function focusShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.key !== '/' || event.altKey || event.shiftKey) return;
    if (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]') && !event.ctrlKey && !event.metaKey) return;
    if (document.querySelector(':is([role="dialog"],[role="alertdialog"],[role="menu"],dialog[open]):not([hidden],[data-state="closed"])')) return;
    event.preventDefault();
    focus();
  }
  function afterApps() {
    appsOpen = false;
    void tick().then(focus);
  }
</script>

<svelte:window onkeydown={focusShortcut} />

{#snippet appLinks()}
  <AppTiles />
  <button type="button" class="hover:bg-accent text-muted-foreground mt-2 flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-sm" onclick={afterApps}>
    <Search class="size-4" />Search apps on Home
  </button>
{/snippet}

<header class="border-border flex shrink-0 flex-wrap items-center gap-x-1 border-b px-2 pt-[env(safe-area-inset-top)] pb-2 md:min-h-[49px] md:flex-nowrap md:px-[3vw] md:py-0">
  <button type="button" class="{button} md:order-last" title="Open Settings" aria-label="Open Settings" onclick={() => void globalSettingsStore.loadManifest()}>
    <Settings class="size-5 md:size-4" />
  </button>
  <span class="min-w-0 flex-1 truncate text-sm font-semibold md:hidden">{appName}</span>
  <div class="bg-secondary focus-within:ring-ring order-last flex w-full min-w-0 items-center gap-1 rounded-xl px-1 focus-within:ring-1 md:order-first md:mr-2 md:w-auto md:flex-1">
    <label for={promptId} class="text-muted-foreground cursor-text px-2 py-2"><Search class="size-4" /></label>
    <textarea
      bind:this={input}
      id={promptId}
      aria-label="Search or ask Manager"
      {placeholder}
      rows="1"
      bind:value={search}
      readonly={busy}
      class="placeholder:text-muted-foreground max-h-36 min-h-11 min-w-0 flex-1 resize-none bg-transparent py-2.5 text-base leading-6 outline-none md:min-h-9 md:py-2 md:text-sm md:leading-5"
      enterkeyhint={selected ? 'go' : 'send'}
      spellcheck="false"
      autocapitalize="none"
      onkeydown={keydown}
      onclick={() => select(null)}></textarea>
    {#if search}
      <button type="button" class={button} title="Clear search" aria-label="Clear search" disabled={busy} onclick={clear}><X class="size-4" /></button>
      {#if search.trim() && managerReady}
        <button
          type="button"
          class="text-primary hover:bg-background/50 inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-sm disabled:opacity-60 md:min-h-8"
          aria-label="Ask Manager"
          title="Ask Manager"
          disabled={busy}
          onpointerdown={(event) => event.preventDefault()}
          onclick={send}
        >
          {#if busy}<LoaderCircle class="size-4 animate-spin" />{:else}<Sparkles class="size-4" />{/if}
          <span class="md:hidden">Ask</span>{#if !selected}<span class="hidden md:inline">↵</span>{/if}
        </button>
      {/if}
    {:else}
      <kbd class="text-muted-foreground bg-background mr-2 hidden rounded px-1.5 text-xs md:block">/</kbd>
    {/if}
    <span class="sr-only" aria-live="polite">{selected?.textContent ?? ''}</span>
  </div>
  <button
    type="button"
    class="{button} gap-2 max-md:hidden md:w-auto md:px-2"
    title="Command palette ({launcherShortcut})"
    aria-label="Command palette"
    onclick={() => launchWorkspace({ view: 'global' })}
  >
    <Terminal class="size-4" /><kbd class="border-border hidden rounded border px-1.5 text-xs lg:inline">{launcherShortcut}</kbd>
  </button>
  {#if serverCapabilities.apps && appsStore.loaded && appsStore.apps.length}
    {#if isMobileViewport()}
      <Dialog.Root bind:open={appsOpen}>
        <Dialog.Trigger class={button} title="Apps" aria-label="Apps"><Apps class="size-4" /></Dialog.Trigger>
        <Dialog.Content class="top-auto bottom-0 w-full max-w-full translate-y-0 rounded-b-none pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-full">
          <Dialog.Title>Apps</Dialog.Title>{@render appLinks()}
        </Dialog.Content>
      </Dialog.Root>
    {:else}
      <Popover.Root bind:open={appsOpen}>
        <Popover.Trigger class={button} title="Apps" aria-label="Apps"><Apps class="size-4" /></Popover.Trigger>
        <Popover.Content align="end" aria-label="Apps" class="max-h-[75dvh] w-[min(34rem,90vw)] overflow-y-auto p-2">{@render appLinks()}</Popover.Content>
      </Popover.Root>
    {/if}
  {/if}
</header>
