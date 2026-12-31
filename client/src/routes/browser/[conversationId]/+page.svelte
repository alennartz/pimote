<script lang="ts">
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import BrowserViewer from '#lib/browser/BrowserViewer.svelte';
  import { uploadImages } from '#lib/image-upload.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { openBrowserSocket, conversationBrowsers } from '#lib/stores/conversation-browsers.svelte.js';

  const conversationId = $derived(connection.publicConversationId(page.params.conversationId ?? ''));
  const params = $derived(new URLSearchParams(page.url.hash.slice(1)));
  const directory = $derived(conversationBrowsers.current?.conversationId === conversationId ? conversationBrowsers.current : undefined);

  function connect(name: string) {
    return openBrowserSocket(directory!, name, 'viewer');
  }

  async function deliver(text: string, images: string[]) {
    const owner = conversationId;
    const from = params.get('from');
    const refs = await uploadImages(images);
    await rotation.submitFeedback(from, owner, async (id) => {
      const response = await connection.send({ type: 'submit_chat_message', conversationId: owner, message: text, delivery: 'steer', images: refs, clientMessageId: id });
      if (!response.success) throw new Error(response.error ?? 'Feedback could not be sent');
    });
  }
</script>

{#if connection.ready && !connection.subscribedConversations.has(conversationId)}
  <div class="text-muted-foreground grid h-full place-items-center p-6 text-center">
    <a class="underline" href={resolve('/conversations/[conversationId]', { conversationId })} data-sveltekit-replacestate>Return to conversation</a>
  </div>
{:else}
  <BrowserViewer {conversationId} preferred={params.get('name') ?? ''} names={directory?.names ?? []} {connect} {deliver} />
{/if}
