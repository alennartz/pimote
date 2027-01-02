<script lang="ts">
  import CreateWorkspaceDialog from '#lib/components/CreateWorkspaceDialog.svelte';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import AgentSettings from './AgentSettings.svelte';
  import TeamProfile from './TeamProfile.svelte';

  function close() {
    homeNavigation.dialog = undefined;
  }
</script>

{#if homeNavigation.dialog}
  {#key homeNavigation.dialog}
    {@const dialog = homeNavigation.dialog}
    {#if dialog.kind === 'team'}
      <TeamProfile id={dialog.id} onClose={close} />
    {:else if dialog.id}
      <AgentSettings agentId={dialog.id} onClose={close} />
    {:else}
      <CreateWorkspaceDialog kind="agent" onClose={close} />
    {/if}
  {/key}
{/if}
