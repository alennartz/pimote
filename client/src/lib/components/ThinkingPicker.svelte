<script lang="ts">
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
    DropdownMenuLabel,
    DropdownMenuSeparator,
  } from '#lib/components/ui/dropdown-menu/index.js';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

  let { variant = 'inline' }: { variant?: 'inline' | 'pane' } = $props();

  let conversation = $derived(sessionRegistry.viewedConversation);
  let levels = $derived(conversation?.availableThinkingLevels ?? []);
  let selectedLevel = $derived(conversation?.thinkingLevel ?? 'off');

  function chooseLevel(level: string): void {
    if (conversation) void sessionRegistry.sendSurfaceCommand(conversation.sessionId, { type: 'set_thinking_level', level });
  }

  function labelFor(level: string): string {
    return level.charAt(0).toUpperCase() + level.slice(1);
  }
</script>

<DropdownMenu>
  {#if variant === 'pane'}
    <DropdownMenuTrigger class="group focus-visible:ring-ring min-w-0 cursor-pointer space-y-1 rounded-md text-left outline-none focus-visible:ring-2">
      <span class="text-muted-foreground block text-xs">Thinking</span>
      <span class="bg-secondary group-hover:bg-accent border-border flex min-h-11 items-center justify-between gap-1 rounded-lg border px-2 text-[13px] md:min-h-9">
        <span class="truncate">{labelFor(selectedLevel)}</span>
        <ChevronDown class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </span>
    </DropdownMenuTrigger>
  {:else}
    <DropdownMenuTrigger
      class="text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 min-w-0 shrink-0 items-center gap-1 rounded-md px-2 text-xs"
      title="Thinking level: {selectedLevel}"
    >
      <span class="truncate">{labelFor(selectedLevel)}</span>
      <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
    </DropdownMenuTrigger>
  {/if}
  <DropdownMenuContent side={variant === 'pane' ? 'bottom' : 'top'} align="start" class="min-w-36">
    <DropdownMenuLabel>Thinking Level</DropdownMenuLabel>
    <DropdownMenuSeparator />
    <DropdownMenuRadioGroup bind:value={selectedLevel} onValueChange={(value) => chooseLevel(value)}>
      {#each levels as level (level)}
        <DropdownMenuRadioItem value={level}>
          {labelFor(level)}
        </DropdownMenuRadioItem>
      {/each}
    </DropdownMenuRadioGroup>
  </DropdownMenuContent>
</DropdownMenu>
