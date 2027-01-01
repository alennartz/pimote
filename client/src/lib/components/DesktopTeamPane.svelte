<script lang="ts">
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import DesktopSidePane from './DesktopSidePane.svelte';
  import TeamPane from './TeamPane.svelte';

  let { visible }: { visible: boolean } = $props();
  const rootId = $derived(conversationRegistry.viewedConversationId);

  $effect(() => desktopPanes.reconcile(visible));
</script>

{#if visible && rootId && desktopPanes.rightOpen}
  <DesktopSidePane
    side="right"
    width={desktopPanes.widths.right}
    maxWidth={desktopPanes.widths.rightMax}
    expanded={desktopPanes.expanded}
    onresize={(width) => (desktopPanes.rightWidth = width)}
  >
    <TeamPane
      rootConversationId={rootId}
      agents={desktopPanes.agents}
      expanded={desktopPanes.expanded}
      onExpand={() => (desktopPanes.expanded = !desktopPanes.expanded)}
      onAgents={() => (desktopPanes.agents = true)}
      onBack={() => (desktopPanes.agents = false)}
      onClose={() => desktopPanes.closeRight()}
    />
  </DesktopSidePane>
{/if}
