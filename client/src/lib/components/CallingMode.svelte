<script lang="ts">
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { voiceCallStore, getRemoteAudioLevel } from '#lib/stores/voice-call-store.js';
  import { getConversationDisplayName } from '#lib/conversation-summary.js';
  import { deriveAgentState } from './call-state.js';
  import CallHeader from './CallHeader.svelte';
  import CallGestureZone from './CallGestureZone.svelte';
  import MessageList from './MessageList.svelte';

  // Sample remote audio level at 100ms (10Hz) — matches the analyser rate
  // wired through `voice-call-seams.ts`. Only sample while phase ===
  // 'connected'; during binding/connecting the seam returns 0 anyway and
  // the timer is wasted work.
  let remoteAudioLevel = $state(0);
  $effect(() => {
    if (voiceCallStore.state.phase !== 'connected') {
      remoteAudioLevel = 0;
      return;
    }
    const id = setInterval(() => {
      remoteAudioLevel = getRemoteAudioLevel();
    }, 100);
    return () => clearInterval(id);
  });

  let viewed = $derived(conversationRegistry.viewed);
  let agentState = $derived(
    deriveAgentState({
      isStreaming: !!viewed?.isStreaming,
      remoteAudioLevel,
      speakingThreshold: 0.02,
    }),
  );

  let workspacePath = $derived(viewed?.workspacePath ?? null);
  let conversationDisplayName = $derived(getConversationDisplayName(viewed ?? null));
</script>

<div data-rotation-protected class="bg-background text-foreground fixed inset-0 z-40 flex flex-col">
  <CallHeader {conversationDisplayName} {workspacePath} startedAt={voiceCallStore.state.startedAt} micMuted={voiceCallStore.state.micMuted} {agentState} {remoteAudioLevel} />

  <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
    <MessageList readOnly />
  </div>

  <CallGestureZone />
</div>
