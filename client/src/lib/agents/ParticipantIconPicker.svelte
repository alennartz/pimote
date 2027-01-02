<script lang="ts">
  import { MAX_AGENT_ICON_BYTES } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import ParticipantIcon from './ParticipantIcon.svelte';

  let { id, kind, icon = $bindable() }: { id: string; kind: 'agent' | 'human'; icon?: File | null } = $props();
  const custom = $derived(!!conversationDirectory.iconRevision(kind, id) && !(kind === 'human' && conversationDirectory.inheritedUserIcon));
  let input: HTMLInputElement;
  let error = $state('');

  function choose() {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.size || file.size > MAX_AGENT_ICON_BYTES || (!file.name.toLowerCase().endsWith('.svg') && file.type !== 'image/svg+xml')) {
      error = `Choose a nonempty SVG file up to ${MAX_AGENT_ICON_BYTES / 1024} KiB.`;
      return;
    }
    error = '';
    icon = file;
  }
</script>

<div class="flex flex-wrap items-center gap-3 pt-3.5">
  <div class="bg-background grid size-14 shrink-0 place-items-center rounded-xl border">
    {#if icon}
      {#await icon.text() then svg}
        <img class="size-10 object-contain" src="data:image/svg+xml;charset=utf-8,{encodeURIComponent(svg)}" alt="New icon" />
      {:catch}
        <span class="text-destructive text-xs">Error</span>
      {/await}
    {:else}
      <ParticipantIcon {kind} {id} defaultOnly={icon === null} class="size-10" />
    {/if}
  </div>
  <!-- An image accept filter can route Android to Photos instead of Files. -->
  <input type="file" class="hidden" aria-label="Choose SVG icon" bind:this={input} onchange={choose} />
  <Button type="button" variant="outline" class="max-md:min-h-11" onclick={() => input.click()}>Change icon</Button>
  {#if icon || (custom && icon !== null)}
    <Button
      type="button"
      variant="ghost"
      class="max-md:min-h-11"
      onclick={() => {
        error = '';
        icon = custom ? null : undefined;
      }}
    >
      Reset to default
    </Button>
  {/if}
</div>
{#if error}<p role="alert" class="text-destructive mt-2 text-sm">{error}</p>{/if}
