<script lang="ts">
  import { onMount } from 'svelte';
  import QuoteSelection from '#lib/components/QuoteSelection.svelte';
  import TextBlock from '#lib/components/TextBlock.svelte';
  import { startReportThemeBridge } from '#lib/theme-bridge.js';
  import { restoreInteractions } from '#lib/rich/interactive/mount.js';
  import { connectResponseWindow, type ResponseSnapshot } from '#lib/rich/response-window.js';

  let container = $state<HTMLElement>();
  let response = $state.raw<ResponseSnapshot>();
  let notice = $state('');
  let link = $state.raw<ReturnType<typeof connectResponseWindow>>();

  onMount(startReportThemeBridge);

  onMount(() => {
    let dismiss: ReturnType<typeof setTimeout>;
    const reader = connectResponseWindow(
      location.hash.slice(1),
      (snapshot) => {
        restoreInteractions(snapshot.interactions);
        response = snapshot;
        notice = '';
      },
      (message) => {
        notice = message;
        clearTimeout(dismiss);
        if (response) dismiss = setTimeout(() => (notice = ''), 3500);
      },
    );
    link = reader;
    return () => {
      clearTimeout(dismiss);
      reader.close();
    };
  });
</script>

<svelte:head>
  <title
    >{response?.blocks[0]?.text
      .trim()
      .split('\n', 1)[0]
      .replace(/^#+\s*/, '')
      .slice(0, 80) || 'Response'} — Pimote</title
  >
</svelte:head>

<main bind:this={container} class="h-dvh overflow-auto p-4 text-[0.9rem] sm:p-6">
  {#if response && link}
    {#if response.canReply && container}<QuoteSelection {container} addToReply={link.addToReply} />{/if}
    {#each response.blocks as block, index (index)}
      <TextBlock {...block} rich cwd={response.cwd} openFile={link.openFile} addToReply={response.canReply ? link.addToReply : undefined} />
    {/each}
    {#if notice}
      <div role="status" class="bg-popover text-popover-foreground fixed right-4 bottom-4 left-4 mx-auto w-fit rounded-lg border px-3 py-2 text-sm shadow-md">{notice}</div>
    {/if}
  {:else}
    <p role="status" class="text-muted-foreground">{notice || 'Opening response…'}</p>
  {/if}
</main>
