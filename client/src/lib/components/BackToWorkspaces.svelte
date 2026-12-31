<script lang="ts">
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
</script>

<button
  type="button"
  class="text-muted-foreground hover:text-foreground grid size-11 shrink-0 place-items-center rounded-md"
  aria-label={homeNavigation.agents ? 'Back to agents' : 'Back to workspaces'}
  onclick={() => conversationRegistry.goHome()}
>
  <ArrowLeft class="size-5" />
</button>
