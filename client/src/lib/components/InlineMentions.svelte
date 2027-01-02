<script lang="ts">
  import { conversationMentionSpans, type ConversationMember } from '@pimote/shared';
  import InlineMention from './InlineMention.svelte';

  let { text, members }: { text: string; members: ConversationMember[] } = $props();
  const spans = $derived(conversationMentionSpans(text, members));
</script>

{#each spans as span, i (span.start)}{text.slice(spans[i - 1]?.end ?? 0, span.start)}<InlineMention
    member={span.member}
    handle={text.slice(span.start + 1, span.end)}
  />{/each}{text.slice(spans.at(-1)?.end ?? 0)}
