<script lang="ts">
  import { page } from '$app/state';
  import BrowserViewer from '#lib/browser/BrowserViewer.svelte';
  import { uploadImages } from '#lib/image-upload.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionBrowsers } from '#lib/stores/session-browsers.svelte.js';

  const sessionId = $derived(page.params.sessionId ?? '');
  const directory = $derived(sessionBrowsers.current?.sessionId === sessionId ? sessionBrowsers.current : undefined);

  function connect(name: string) {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const query = new URLSearchParams({ clientId: connection.clientId, sessionId, name });
    return new WebSocket(`${protocol}//${location.host}/ws/browser?${query}`, directory!.key);
  }

  async function deliver(text: string, images: string[]) {
    const owner = sessionId;
    const refs = await uploadImages(images);
    const response = await connection.send({ type: 'submit_chat_message', sessionId: owner, message: text, delivery: 'steer', images: refs, clientMessageId: crypto.randomUUID() });
    if (!response.success) throw new Error(response.error ?? 'Feedback could not be sent');
  }
</script>

{#if connection.ready && !connection.subscribedSessions.has(sessionId)}
  <div class="text-muted-foreground grid h-full place-items-center p-6 text-center">Open the originating session in Pimote to view its browser.</div>
{:else}
  <BrowserViewer {sessionId} names={directory?.names ?? []} {connect} {deliver} />
{/if}
