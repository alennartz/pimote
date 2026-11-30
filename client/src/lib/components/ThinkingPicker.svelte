<script lang="ts">
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
    DropdownMenuLabel,
    DropdownMenuSeparator,
  } from '$lib/components/ui/dropdown-menu/index.js';
  import { Button } from '$lib/components/ui/button/index.js';
  import BrainCog from '@lucide/svelte/icons/brain-cog';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';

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
    <DropdownMenuTrigger
      class="focus-visible:ring-ring grid min-h-11 w-full min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-end gap-x-2 rounded-sm text-left outline-none focus-visible:ring-2"
    >
      <span class="text-muted-foreground col-span-2 text-sm">Thinking</span>
      <span class="truncate text-base font-medium">{labelFor(selectedLevel)}</span>
      <ChevronDown class="text-muted-foreground mb-1 size-4" aria-hidden="true" />
    </DropdownMenuTrigger>
  {:else}
    <DropdownMenuTrigger>
      <Button variant="ghost" size="xs" class="text-muted-foreground gap-1 max-md:min-h-11 max-md:px-3" title="Thinking level: {selectedLevel}">
        <BrainCog class="size-3" />
        <span class="text-xs">{labelFor(selectedLevel)}</span>
      </Button>
    </DropdownMenuTrigger>
  {/if}
  <DropdownMenuContent align="start" class="min-w-36">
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
