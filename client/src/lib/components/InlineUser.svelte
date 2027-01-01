<script lang="ts">
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { connection } from '#lib/stores/connection.svelte.js';

  let { username, conversationId }: { username: string; conversationId?: string } = $props();
</script>

<ParticipantIcon kind="human" id={username} defaultOnly={!connection.isLocalConversation(conversationId)} class="mr-1 inline-block size-[1em] align-[-0.12em]" />{username}
