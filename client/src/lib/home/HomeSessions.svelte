<script lang="ts" generics="T extends SessionInfo | TaskSession">
  import type { Snippet } from 'svelte';
  import type { SessionInfo, TaskSession } from '@pimote/shared';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';

  let {
    sessions,
    children,
    includeArchived = false,
    searching = false,
  }: {
    sessions: T[];
    children: Snippet<[T]>;
    includeArchived?: boolean;
    searching?: boolean;
  } = $props();

  function group(session: T) {
    if (session.archived) return 3;
    if (sessionRegistry.isActiveSession(session.id) || session.openUsers?.includes(userIdentity.connectionName)) return 0;
    return session.openUsers?.length ? 1 : 2;
  }

  function modified(session: T) {
    return 'updatedAt' in session ? session.updatedAt : Date.parse(session.modified);
  }

  const rows = $derived(
    sessions.filter((session) => !session.archived || includeArchived || workspaceStore.showArchived).sort((a, b) => group(a) - group(b) || modified(b) - modified(a)),
  );
</script>

<div class="max-h-[min(50dvh,24rem)] overflow-y-auto pr-2 pb-2 pl-8 max-md:pl-3">
  {#each rows as session (session.id)}
    {@render children(session)}
  {:else}
    <p class="text-muted-foreground px-2 py-1 text-[13px]">{searching ? 'No matching sessions' : 'No sessions yet'}</p>
  {/each}
</div>
