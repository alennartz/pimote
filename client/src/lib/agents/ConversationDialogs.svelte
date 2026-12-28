<script lang="ts">
  import CreateWorkspaceDialog from '#lib/components/CreateWorkspaceDialog.svelte';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import ConversationProfile from './ConversationProfile.svelte';

  function close() {
    homeNavigation.dialog = undefined;
  }
</script>

{#if homeNavigation.dialog?.kind === 'agent'}
  <CreateWorkspaceDialog kind="persona" onClose={close} />
{:else if homeNavigation.dialog}
  {#key homeNavigation.dialog}
    <ConversationProfile id={homeNavigation.dialog.kind === 'manage' ? homeNavigation.dialog.id : undefined} onClose={close} />
  {/key}
{/if}
