<script lang="ts">
  import Mic from '@lucide/svelte/icons/mic';
  import MicOff from '@lucide/svelte/icons/mic-off';
  import OctagonX from '@lucide/svelte/icons/octagon-x';
  import Phone from '@lucide/svelte/icons/phone';
  import PhoneOff from '@lucide/svelte/icons/phone-off';
  import X from '@lucide/svelte/icons/x';
  import { getConversationDisplayName } from '#lib/conversation-summary.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';
  import { formatCallDuration } from './call-state.js';
  import { Button } from './ui/button/index.js';

  const call = $derived(voiceCallStore.state);
  const name = $derived(
    call.queue ? 'Work queue' : (getConversationDisplayName(call.conversationId ? conversationRegistry.conversations[call.conversationId] : null) ?? 'Voice call'),
  );
  const ending = $derived(call.phase === 'ending');
  const phoneCall = $derived(voiceCallStore.phoneCall);
  const status = $derived.by(() => {
    if (ending) return 'Ending…';
    if (call.phase !== 'connected') return 'Connecting…';
    if (phoneCall?.held) return 'On hold';
    if (phoneCall?.systemMuted) return 'Muted by Android';
    return call.micMuted ? 'Muted' : 'Connected';
  });
  const mute = $derived(call.micMuted ? 'Unmute microphone' : 'Mute microphone');
  const abort = 'Abort current response';
  let now = $state(Date.now());
  $effect(() => {
    if (call.startedAt === null) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  function failureMessage(error: string) {
    switch (error) {
      case 'in_use':
      case 'call_bind_failed_owned':
        return 'Another device is already on this call.';
      case 'displaced':
      case 'call_displaced':
        return 'Another device took over the call.';
      case 'voice_disconnected':
        return 'The call ended because the server connection was lost.';
      case 'voice_disabled':
        return 'Voice calling is disabled on this server.';
      case 'phone_profile_mismatch':
        return 'Match your phone and web profiles in Settings → This phone to start a call.';
      case 'signed_out':
        return 'Sign in under Settings → This phone to make a call.';
      case 'phone_unreachable':
        return 'Could not reach the phone. Reopen Pimote on your phone and try again.';
      case 'permission_denied':
        return 'Allow Pimote to access the microphone and nearby devices in Android settings.';
      case 'call_bind_failed_unsupported_conversation':
        return 'This conversation does not support voice calls.';
      case 'call_bind_failed_conversation_not_found':
      case 'conversation_gone':
        return 'This conversation is no longer open.';
      case 'microphone_denied':
        return 'Allow microphone access in your browser to start a call.';
      case 'call_abort_failed':
        return 'Could not stop the agent. Try aborting again.';
      case 'call_bind_failed_internal':
        return 'Could not start the call. Try again.';
      case 'call_ended_error':
        return 'The voice call ended unexpectedly.';
      default:
        return 'Could not connect the voice call. Check your microphone and connection, then try again.';
    }
  }
</script>

{#if call.phase !== 'idle'}
  <section
    aria-label="Voice call"
    data-mobile-layout-banner
    data-rotation-protected
    class="border-status-connected/25 bg-status-connected/10 flex shrink-0 items-center justify-center gap-1 border-b px-2 pt-[max(env(safe-area-inset-top),0.25rem)] pb-1 text-sm md:gap-3"
  >
    <Phone class="text-status-connected size-4 shrink-0 max-sm:hidden" aria-hidden="true" />
    <div class="flex min-w-0 items-center gap-x-3 pl-1 max-sm:mr-auto max-sm:flex-col max-sm:items-start">
      <strong class="max-w-full truncate font-semibold">{name}</strong>
      <span role="status" class="text-muted-foreground whitespace-nowrap max-sm:text-xs">
        {status}
        {#if call.startedAt !== null}
          <span aria-hidden="true" class="ml-1 tabular-nums">{formatCallDuration(now - call.startedAt)}</span>
        {/if}
      </span>
    </div>
    <Button
      variant="ghost"
      class="size-11 rounded-full md:h-9 md:w-auto md:px-3 {call.micMuted ? 'bg-status-reconnecting/20' : ''}"
      title={mute}
      aria-label={mute}
      disabled={ending || phoneCall?.held || phoneCall?.systemMuted}
      onclick={() => voiceCallStore.toggleMute()}
    >
      {#if call.micMuted}<MicOff />{:else}<Mic />{/if}
      <span class="max-md:hidden">{call.micMuted ? 'Unmute' : 'Mute'}</span>
    </Button>
    <Button
      variant="ghost"
      class="size-11 rounded-full md:h-9 md:w-auto md:px-3"
      title={abort}
      aria-label={abort}
      disabled={call.phase !== 'connected'}
      onclick={() => void voiceCallStore.abortAgent()}
    >
      <OctagonX /><span class="max-md:hidden">Abort</span>
    </Button>
    <Button
      variant="destructive"
      class="size-11 rounded-full md:h-9 md:w-auto md:px-4"
      title="Hang up"
      aria-label="Hang up"
      disabled={ending}
      onclick={() => void voiceCallStore.endCall()}
    >
      <PhoneOff /><span class="max-md:hidden">Hang up</span>
    </Button>
  </section>
{/if}
{#if call.lastError && !ending}
  <div
    role="alert"
    data-mobile-layout-banner
    class="border-destructive/30 bg-destructive/10 flex shrink-0 items-center justify-center gap-2 border-b px-3 pt-[env(safe-area-inset-top)] text-sm"
  >
    <span>{failureMessage(call.lastError)}</span>
    {#if voiceCallStore.takeOver}
      <Button variant="outline" aria-label="Take over" onclick={() => void voiceCallStore.takeOver?.().catch((error) => console.warn('[voice] Takeover failed', error))}>
        Take over
      </Button>
    {/if}
    <Button variant="ghost" class="size-11 md:size-9" aria-label="Dismiss call error" onclick={() => voiceCallStore.dismissError()}><X /></Button>
  </div>
{/if}
