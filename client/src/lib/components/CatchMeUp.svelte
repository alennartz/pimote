<script lang="ts">
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import RecapVisit from './RecapVisit.svelte';

  let { hidden = false }: { hidden?: boolean } = $props();
  const sessionId = $derived(sessionRegistry.viewedSurfaceSessionId);
  const child = $derived(sessionRegistry.viewedSubagentAttachment);
  const visitKey = $derived(JSON.stringify([userIdentity.connectionName, sessionId, child?.rootSessionId, child?.path, child?.incarnation]));
</script>

{#if sessionId && !sessionRegistry.viewedConversation?.durable && !sessionId.startsWith('pending-')}
  {#key visitKey}
    <RecapVisit {sessionId} {hidden} />
  {/key}
{/if}
