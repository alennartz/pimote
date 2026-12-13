<script lang="ts">
  import { mount, unmount, type Snippet } from 'svelte';
  import { boardMention, boardRecipients } from '#lib/board-mentions.js';
  import InlineBoardMembers from './InlineBoardMembers.svelte';
  import CodeBlock from './CodeBlock.svelte';

  let {
    label,
    text,
    streaming = false,
    separated = false,
    board,
    mentions,
    identity,
  }: {
    label?: string;
    text: string | undefined;
    streaming?: boolean;
    separated?: boolean;
    board?: 'local' | 'downstream';
    mentions?: readonly string[];
    identity?: Snippet<['local' | 'downstream', string]>;
  } = $props();

  const decorateMarkdown = $derived.by(() => {
    if (!board || !identity || !text?.includes('@')) return;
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
  <section class="subagent-text-section" class:subagent-text-section-separated={separated} aria-label={label}>
    {#key label}
      <CodeBlock content={text} mode="markdown" language={null} {streaming} {decorateMarkdown} />
    {/key}
  </section>
{/if}

<style>
  .subagent-text-section {
    min-width: 0;
    margin-top: 0.55rem;
  }

  .subagent-text-section-separated {
    margin-top: 0.75rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--border);
  }
</style>
