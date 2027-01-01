<script lang="ts">
  import type { ConversationMember } from '@pimote/shared';
  import Users from '@lucide/svelte/icons/users';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';

  let {
    member,
    username,
    handle,
    mirror = false,
  }: {
    member?: ConversationMember;
    username?: string;
    handle: string;
    mirror?: boolean;
  } = $props();
</script>

<mark class="rounded bg-(--link)/15 text-(--link)" class:mirror title={member?.name ?? '@' + handle}>
  <span class="glyph">
    {#if !member && handle === 'all'}
      <Users class="absolute inset-0 size-full" aria-hidden="true" />
    {:else}
      <ParticipantIcon kind={member?.kind ?? (username ? 'human' : 'coding')} id={member?.id ?? username ?? ''} class="absolute inset-0 size-full!" />
    {/if}<span class="token">@</span>
  </span>{handle}
</mark>

<style>
  mark:not(.mirror) {
    padding: 0.06em 0.22em;
    box-decoration-break: clone;
  }

  /* Preserve the literal @ for copying, passage offsets and the textarea's caret. */
  .glyph {
    position: relative;
  }

  mark:not(.mirror) .glyph {
    display: inline-block;
    line-height: 1em;
    width: 1em;
    margin-right: 0.14em;
  }

  .token {
    color: transparent;
  }
</style>
