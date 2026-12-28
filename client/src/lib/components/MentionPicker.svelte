<script lang="ts">
  import AtSign from '@lucide/svelte/icons/at-sign';
  import { Popover, PopoverContent, PopoverTrigger } from '#lib/components/ui/popover/index.js';
  import type { MentionChoice } from '#lib/conversation-mentions.js';
  import CommandAutocomplete from './CommandAutocomplete.svelte';

  let { mentions, sessionId, onopen, oninsert }: { mentions: MentionChoice[]; sessionId: string; onopen: () => void; oninsert: (token: string) => void } = $props();
  const pickerId = $props.id();
  let open = $state(false);
  let query = $state('');
  let input: HTMLInputElement | undefined = $state();
  let results: CommandAutocomplete | undefined = $state();
  let pendingToken: string | undefined;

  function navigate(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown') results?.moveDown();
    else if (event.key === 'ArrowUp') results?.moveUp();
    else if (event.key === 'Enter') results?.accept();
    else return;
    event.preventDefault();
  }
</script>

<Popover bind:open>
  <PopoverTrigger
    class="text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:text-primary flex size-8 shrink-0 items-center justify-center rounded-md max-md:absolute max-md:right-11 max-md:bottom-0.5 max-md:size-10"
    title="Mention a person or Agent"
    aria-label="Mention a person or Agent"
  >
    <AtSign class="size-[18px]" />
  </PopoverTrigger>
  <PopoverContent
    side="top"
    sideOffset={6}
    collisionPadding={6}
    aria-label="Mention a person or Agent"
    class="text-foreground border-border/70 flex max-h-[min(24rem,var(--bits-popover-content-available-height))] w-[365px] max-w-[95vw] flex-col rounded-[14px] border bg-(--surface-sunken) p-1.5 text-sm shadow-xl ring-0"
    onOpenAutoFocus={(event) => {
      event.preventDefault();
      onopen();
      input?.focus({ preventScroll: true });
    }}
    onCloseAutoFocus={(event) => {
      query = '';
      if (!pendingToken) return;
      event.preventDefault();
      oninsert(pendingToken);
      pendingToken = undefined;
    }}
  >
    <input
      bind:this={input}
      bind:value={query}
      role="combobox"
      aria-label="Search people and Agents"
      aria-expanded="true"
      aria-controls={pickerId}
      aria-activedescendant={results?.activeOptionId()}
      placeholder="Search people and Agents…"
      autocomplete="off"
      spellcheck={false}
      onkeydown={navigate}
      class="border-border/55 mb-1 min-w-0 border-b bg-transparent p-2.5 outline-none"
    />
    <CommandAutocomplete
      bind:this={results}
      {pickerId}
      {mentions}
      {query}
      {sessionId}
      mode="mentions"
      items={[]}
      commandName=""
      visible={open}
      onselect={(item) => {
        pendingToken = item.value;
        open = false;
      }}
    />
  </PopoverContent>
</Popover>
