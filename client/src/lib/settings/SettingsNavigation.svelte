<script lang="ts" module>
  import type Settings from '@lucide/svelte/icons/settings';
  import type { ResolvedTheme } from '@pimote/shared';

  export interface Pane {
    key: string;
    label: string;
    subtitle: string;
    icon: typeof Settings;
    dirty?: boolean;
    disabled?: boolean;
    theme?: ResolvedTheme | null;
    keywords?: string;
  }
  export interface PaneGroup {
    label: string;
    panes: Pane[];
  }
</script>

<script lang="ts">
  import Search from '@lucide/svelte/icons/search';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import ThemePreview from './ThemePreview.svelte';
  import { matchesConfiguration, matchesSearch } from './document.js';

  let {
    mobile,
    groups,
    current,
    query = $bindable(),
    select,
    disabled,
  }: {
    mobile: boolean;
    groups: PaneGroup[];
    current?: Pane;
    query: string;
    select: (pane: Pane) => void;
    disabled: boolean;
  } = $props();

  const visible = $derived(
    groups
      .map((group) => ({
        ...group,
        panes: group.panes.filter(
          (pane) => matchesSearch(query, `${group.label} ${pane.label} ${pane.subtitle} ${pane.keywords ?? ''}`) || (pane.key === 'configuration' && matchesConfiguration(query)),
        ),
      }))
      .filter((group) => group.panes.length),
  );
</script>

<nav class:mobile aria-label="Settings pages">
  {#if !mobile}<h2>Settings</h2>{/if}
  <label class="search">
    <Search class="size-4 shrink-0" />
    <input class="text-foreground min-w-0 flex-1 outline-none" type="search" aria-label="Search settings" placeholder="Search settings" autocomplete="off" bind:value={query} />
  </label>
  {#each visible as group (group.label)}
    <h3>{group.label}</h3>
    <div class="group-list">
      {#each group.panes as pane (pane.key)}
        <button
          type="button"
          aria-label={pane.label}
          aria-current={!mobile && current?.key === pane.key ? 'page' : undefined}
          disabled={disabled || pane.disabled}
          onclick={() => select(pane)}
        >
          {#if pane.key === 'user'}
            <ParticipantIcon kind="human" id={userIdentity.connectionName} class="text-status-active size-[1.125rem] shrink-0" />
          {:else}
            <pane.icon class="text-status-active size-[1.125rem] shrink-0" />
          {/if}
          <span class="min-w-0 flex-1">
            <span class="flex items-center gap-2 font-medium">
              <span class="truncate">{pane.label}</span>
              {#if pane.dirty}<span class="bg-status-reconnecting size-1.5 shrink-0 rounded-full"><span class="sr-only">Unsaved changes</span></span>{/if}
            </span>
            <span class="text-muted-foreground mt-0.5 block text-xs break-words">{pane.subtitle}</span>
          </span>
          {#if pane.theme}<span class="w-20 shrink-0"><ThemePreview theme={pane.theme} /></span>{/if}
          {#if mobile}<ChevronRight class="text-muted-foreground size-4 shrink-0" />{/if}
        </button>
      {/each}
    </div>
  {:else}
    <p class="text-muted-foreground py-6 text-center text-sm">No matching settings</p>
  {/each}
</nav>

<style>
  nav {
    flex: none;
    min-height: 0;
    width: clamp(15rem, 28vw, 18rem);
    padding: 18px 14px 24px;
    border-right: 1px solid var(--border);
    background: var(--settings-well);
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    font-size: 0.875rem;
  }
  .mobile {
    flex: 1;
    width: 100%;
    border: 0;
    padding-top: 14px;
    font-size: 0.9375rem;
  }
  h2 {
    font-size: 1.2rem;
    font-weight: 620;
    margin: 0 4px 14px;
  }
  h3 {
    margin: 20px 4px 7px;
    font-size: 0.8rem;
    font-weight: 550;
    color: var(--settings-quiet);
  }
  .search,
  button {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 12px;
  }
  .search {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding-block: 8px;
    color: var(--settings-quiet);
  }
  .mobile .search {
    font-size: 1rem;
    min-height: 44px;
  }
  .search:focus-within {
    outline: 2px solid var(--ring);
  }
  .group-list {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    overflow: hidden;
  }
  button {
    text-align: left;
    cursor: pointer;
    outline-offset: -3px;
  }
  button + button {
    border-top: 1px solid var(--border);
  }
  button:disabled {
    opacity: 0.65;
    cursor: default;
  }
  button:hover:not(:disabled) {
    background: var(--surface-hover);
  }
  button[aria-current] {
    background: color-mix(in srgb, var(--primary) 12%, transparent);
  }
</style>
