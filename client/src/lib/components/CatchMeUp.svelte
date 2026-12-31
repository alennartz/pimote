<script lang="ts">
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import RecapVisit from './RecapVisit.svelte';

  let { hidden = false }: { hidden?: boolean } = $props();
  const conversationId = $derived(conversationRegistry.viewedSurfaceConversationId);
  const child = $derived(conversationRegistry.viewedSubagentAttachment);
  const visitKey = $derived(JSON.stringify([userIdentity.connectionName, conversationId, child?.rootConversationId, child?.path, child?.incarnation]));
</script>

{#if conversationId && !conversationId.startsWith('pending-') && hasConversationFeature(conversationRegistry.viewedConversation, 'recap')}
  {#key visitKey}
    <RecapVisit {conversationId} {hidden} />
  {/key}
{/if}
