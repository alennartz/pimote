<script lang="ts">
  import AgentIcon from '#lib/agents/AgentIcon.svelte';
  import { resolve } from '$app/paths';
  import type { projectReferences } from '#lib/conversation-reference.js';

  let { projection, mirror = false }: { projection: ReturnType<typeof projectReferences>; mirror?: boolean } = $props();

  function copy(event: ClipboardEvent) {
    const selection = window.getSelection();
    if (!event.clipboardData || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const root = event.currentTarget as HTMLElement;
    if (!root.contains(range.commonAncestorContainer)) return;
    const prefix = range.cloneRange();
    prefix.selectNodeContents(root);
    prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    const end = start + range.toString().length;
    event.clipboardData.setData('text/plain', projection.slice(start, end));
    event.preventDefault();
  }
</script>

<span oncopy={copy}>
  {#each projection.parts as part (part.start)}{#if part.id}<a
        class="pointer-events-auto rounded bg-(--link)/15 text-(--link) hover:underline"
        href={resolve('/conversations/[conversationId]', { conversationId: encodeURIComponent(part.id) })}
        title={part.id}
      >
        {part.text}
      </a>{:else if part.mention}<mark class="rounded bg-(--link)/15 text-(--link)" title={part.mention.name}>
        {#if !mirror && part.mention.kind === 'agent'}<AgentIcon id={part.mention.id} class="mr-0.5 inline-block size-[1em] align-[-0.15em]" />{/if}{part.text}
      </mark>{:else}{part.text}{/if}{/each}
</span>
