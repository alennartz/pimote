<script lang="ts">
  import { mount, unmount, type Snippet } from 'svelte';
  import { boardMention, boardRecipients } from '#lib/board-mentions.js';
  import InlineBoardMembers from './InlineBoardMembers.svelte';
  import CollapsibleText from './CollapsibleText.svelte';
  import TextBlock from './TextBlock.svelte';

  let {
    label,
    text,
    streaming = false,
    board,
    mentions,
    identity,
  }: {
    label?: string;
    text: string | undefined;
    streaming?: boolean;
    board?: 'local' | 'downstream';
    mentions?: readonly string[];
    identity?: Snippet<['local' | 'downstream', string]>;
  } = $props();

  let bodyEl = $state<HTMLDivElement | null>(null);
  $effect(() => {
    const viewport = bodyEl;
    if (!streaming || !viewport?.firstElementChild || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      viewport.scrollTop = viewport.scrollHeight;
    });
    observer.observe(viewport.firstElementChild);
    return () => observer.disconnect();
  });

  const decorateMarkdown = $derived.by(() => {
    if (streaming || !board || !identity || !text?.includes('@')) return;
    const scope = board;
    const renderMember = identity;
    const recipients = boardRecipients(text, mentions);
    if (!recipients.size) return;

    return (container: HTMLElement) => {
      container.normalize();
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      const nodes: Node[] = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeValue?.includes('@') && !node.parentElement?.closest('code, pre, a')) nodes.push(node);
      }
      const chips: ReturnType<typeof mount>[] = [];
      for (const node of nodes) {
        const fragment = document.createDocumentFragment();
        for (const part of node.nodeValue!.split(boardMention)) {
          const members = recipients.get(part);
          if (!members) {
            fragment.append(part);
            continue;
          }
          const target = document.createElement('span');
          fragment.append(target);
          chips.push(mount(InlineBoardMembers, { target, props: { board: scope, members, identity: renderMember } }));
        }
        node.parentNode!.replaceChild(fragment, node);
      }
      return () => {
        for (const chip of chips) void unmount(chip);
      };
    };
  });
</script>

{#if text !== undefined}
  {@const lineCount = text.split('\n').length}
  <section class="subagent-text-section" aria-label={label}>
    <CollapsibleText tool bind:bodyEl {streaming} autoExpand={streaming} autoCollapseOffscreen collapsedHeight="420px" needsCollapse={lineCount > 20} {lineCount}>
      {#snippet body()}
        <TextBlock {text} {streaming} decorate={decorateMarkdown} />
      {/snippet}
    </CollapsibleText>
  </section>
{/if}

<style>
  .subagent-text-section {
    min-width: 0;
    flex: 1;
    overflow-wrap: anywhere;
    line-height: 1.6;
  }

  :global(.subagent-text-section) + .subagent-text-section {
    margin-top: 0.55rem;
  }

  .subagent-text-section[aria-label='Error'] {
    color: var(--status-error);
  }
</style>
