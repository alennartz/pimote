<script lang="ts">
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
  } from '#lib/components/ui/dropdown-menu/index.js';
  import RunSettingTrigger from './RunSettingTrigger.svelte';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { hasConversationFeature } from '#lib/conversation-harness.js';

  let { variant = 'inline' }: { variant?: 'inline' | 'pane' } = $props();

  const conversation = $derived(conversationRegistry.viewedConversation);
  const levels = $derived(conversation?.availableThinkingLevels ?? []);
  const selectedLevel = $derived(conversation?.thinkingLevel ?? 'off');
  const streamingLock = $derived(conversation?.isStreaming === true && !hasConversationFeature(conversation, 'configureWhileRunning'));
  const title = $derived(streamingLock ? 'Cannot change thinking level while streaming' : `Thinking level: ${selectedLevel}`);
  let changeError = $state<string>();

  async function chooseLevel(level: string): Promise<void> {
    if (!conversation || streamingLock) return;
    changeError = undefined;
    try {
      const response = await conversationRegistry.sendSurfaceCommand(conversation.conversationId, { type: 'set_thinking_level', level });
      if (!response.success) changeError = response.error || 'Could not change thinking level';
    } catch (error) {
      changeError = (error instanceof Error && error.message) || 'Could not change thinking level';
    }
  }

  function labelFor(level: string): string {
    return level.charAt(0).toUpperCase() + level.slice(1);
  }
</script>

<DropdownMenu
  onOpenChange={(open) => {
    if (open) changeError = undefined;
  }}
>
  <RunSettingTrigger {variant} label="Thinking" value={labelFor(selectedLevel)} {title} disabled={streamingLock} error={changeError} />
  <DropdownMenuContent side={variant === 'pane' ? 'bottom' : 'top'} align="start" class="min-w-36">
    <DropdownMenuLabel>Thinking Level</DropdownMenuLabel>
    <DropdownMenuSeparator />
    <DropdownMenuRadioGroup value={selectedLevel} onValueChange={(value) => void chooseLevel(value)}>
      {#each levels as level (level)}
        <DropdownMenuRadioItem value={level} disabled={streamingLock}>
          {labelFor(level)}
        </DropdownMenuRadioItem>
      {/each}
    </DropdownMenuRadioGroup>
  </DropdownMenuContent>
</DropdownMenu>
