<script lang="ts">
  import { tick } from 'svelte';
  import type { ComposerPolicy } from '#lib/composer-policy.js';
  import type { MentionChoice } from '@pimote/shared';
  import AtSign from '@lucide/svelte/icons/at-sign';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import FileText from '@lucide/svelte/icons/file-text';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import Plus from '@lucide/svelte/icons/plus';
  import Slash from '@lucide/svelte/icons/slash';
  import { Popover, PopoverContent, PopoverTrigger } from '#lib/components/ui/popover/index.js';
  import { resolveFileRefSelection } from '#lib/file-ref-prefix.js';
  import CommandAutocomplete from './CommandAutocomplete.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import ThinkingPicker from './ThinkingPicker.svelte';

  let {
    allowContext,
    disabled,
    conversationId,
    policy,
    mentions,
    onopen,
    onfiles,
    oninsert,
  }: {
    allowContext: boolean;
    disabled: boolean;
    conversationId: string;
    policy: ComposerPolicy;
    mentions: MentionChoice[];
    onopen: () => void;
    onfiles: (files: File[]) => void;
    oninsert: (token: string, mention: boolean) => void;
  } = $props();

  const pickerId = $props.id();
  let picker: HTMLInputElement;
  let open = $state(false);
  let page = $state<'files' | 'commands' | 'mentions' | null>(null);
  let search = $state('');
  let input: HTMLInputElement | undefined = $state();
  let actions: HTMLDivElement | undefined = $state();
  let results: CommandAutocomplete | undefined = $state();
  let pendingToken: string | undefined;

  async function navigate(next: typeof page) {
    const previous = page;
    page = next;
    search = '';
    await tick();
    if (next) input?.focus();
    else actions?.querySelector<HTMLButtonElement>(`[data-page="${previous}"]`)?.focus();
  }

  function select(item: { name: string; value?: string }) {
    if (page === 'files' && item.value) {
      const selection = resolveFileRefSelection(item.value);
      if (selection.nextPrefix) {
        search = selection.nextPrefix.slice(1);
        input?.focus();
        return;
      }
    }
    pendingToken = item.value ?? `/${item.name}`;
    open = false;
  }

  function restoreFocus(event: Event) {
    const mention = page === 'mentions';
    page = null;
    if (!pendingToken) return;
    event.preventDefault();
    oninsert(pendingToken, mention);
    pendingToken = undefined;
  }

  function navigateList(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Enter' && event.target === input) {
      event.preventDefault();
      results?.accept();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const down = event.key === 'ArrowDown';
    if (actions) {
      const buttons = Array.from(actions.querySelectorAll('button'));
      const index = buttons.findIndex((button) => button === document.activeElement);
      buttons[(index + (down ? 1 : -1) + buttons.length) % buttons.length].focus();
    } else {
      input?.focus();
      if (down) results?.moveDown();
      else results?.moveUp();
    }
  }
</script>

{#snippet addContext()}
  <input
    bind:this={picker}
    hidden
    type="file"
    multiple
    onchange={() => {
      if (picker.files) onfiles(Array.from(picker.files));
      picker.value = '';
    }}
  />
  <Popover bind:open>
    <PopoverTrigger
      class="hover:bg-accent text-foreground data-[state=open]:text-primary flex size-8 shrink-0 items-center justify-center rounded-md data-[state=open]:bg-(--surface-sunken)"
      {disabled}
      title="Add context"
      aria-label="Add context"
      onkeydown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          open = true;
        }
      }}
    >
      <Plus class="size-4.5" />
    </PopoverTrigger>
    <PopoverContent
      side="top"
      sideOffset={6}
      collisionPadding={6}
      aria-label="Add context"
      class="text-foreground border-border/70 flex max-h-[min(24rem,var(--bits-popover-content-available-height))] max-w-[95vw] flex-col rounded-[14px] border bg-(--surface-sunken) p-1.5 text-sm shadow-xl ring-0 {page
        ? 'w-[365px]'
        : 'w-[286px]'}"
      onkeydown={navigateList}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        onopen();
        actions?.querySelector('button')?.focus({ preventScroll: true });
      }}
      onEscapeKeydown={(event) => {
        if (!page) return;
        event.preventDefault();
        void navigate(null);
      }}
      onCloseAutoFocus={restoreFocus}
    >
      {#if page && (page === 'files' ? policy.supportsFileReferences : page === 'commands' ? policy.offersSlashSuggestions : mentions.length)}
        {@const label = page === 'mentions' ? 'people and Agents' : page}
        <header class="border-border/55 mb-1 flex items-center gap-1 border-b px-1 pt-1 pb-2">
          <button type="button" class="text-primary hover:bg-muted cursor-pointer rounded-lg p-1.5" aria-label="Back" onclick={() => navigate(null)}>
            <ChevronLeft class="size-4.5" />
          </button>
          <input
            bind:this={input}
            bind:value={search}
            role="combobox"
            aria-label="Search {label}"
            aria-expanded="true"
            aria-controls={pickerId}
            aria-activedescendant={results?.activeOptionId()}
            placeholder="Search {label}…"
            autocomplete="off"
            spellcheck={false}
            class="min-w-0 flex-1 bg-transparent outline-none"
          />
        </header>
        <CommandAutocomplete
          bind:this={results}
          {pickerId}
          items={policy.commandItems}
          mentions={page === 'mentions' ? mentions : []}
          query={page === 'files' ? `@${search.replace(/^@/, '')}` : page === 'commands' ? search.replace(/^\//, '') : search}
          visible={open}
          mode={page === 'files' ? 'fileRefs' : page === 'commands' ? 'command' : 'mentions'}
          {conversationId}
          commandName=""
          onselect={select}
        />
      {:else}
        <div class="actions overflow-y-auto" bind:this={actions}>
          <button
            type="button"
            onclick={() => {
              open = false;
              picker.click();
            }}
          >
            <Paperclip class="text-primary size-[17px]" /><span class="text-left">Attach files<span class="text-muted-foreground block text-xs">From this device</span></span>
          </button>
          {#if policy.supportsFileReferences}
            <button type="button" data-page="files" onclick={() => navigate('files')}>
              <FileText class="text-primary size-[17px]" />Reference workspace file
              <kbd aria-hidden="true">@</kbd><ChevronRight class="size-3.5 opacity-70" />
            </button>
          {/if}
          {#if mentions.length}
            <button type="button" data-page="mentions" onclick={() => navigate('mentions')}>
              <AtSign class="text-primary size-[17px]" />Mention a person or Agent
              <kbd aria-hidden="true">@</kbd><ChevronRight class="size-3.5 opacity-70" />
            </button>
          {/if}
          {#if policy.offersSlashSuggestions}
            <button type="button" data-page="commands" onclick={() => navigate('commands')}>
              <Slash class="text-primary size-[17px]" />Slash commands
              <kbd aria-hidden="true">/</kbd><ChevronRight class="size-3.5 opacity-70" />
            </button>
          {/if}
        </div>
      {/if}
    </PopoverContent>
  </Popover>
{/snippet}

<div class="flex max-w-full min-w-0 flex-[1_1_12rem] items-center gap-0.5">
  {#if allowContext}{@render addContext()}{/if}
  {#if policy.showModel}<ModelPicker />{/if}
  {#if policy.showThinking}<ThinkingPicker />{/if}
</div>

<style>
  .actions button {
    display: flex;
    align-items: center;
    gap: 11px;
    width: 100%;
    padding: 10px;
    border-radius: 8px;
    cursor: pointer;
  }

  .actions button:is(:hover, :focus-visible) {
    background: var(--muted);
  }

  .actions kbd {
    margin-left: auto;
    color: color-mix(in srgb, var(--foreground) 68%, transparent);
    font-size: 13px;
  }
</style>
