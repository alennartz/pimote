<script lang="ts">
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
</script>

<button
  type="button"
  class="text-muted-foreground hover:text-foreground grid size-11 shrink-0 place-items-center rounded-md"
  aria-label={homeNavigation.agents ? 'Back to agents' : 'Back to workspaces'}
  onclick={() => sessionRegistry.goHome()}
>
  <ArrowLeft class="size-5" />
</button>
