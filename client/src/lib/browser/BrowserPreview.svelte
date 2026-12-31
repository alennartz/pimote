<script lang="ts">
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import { openBrowserSocket, type Directory } from '#lib/stores/conversation-browsers.svelte.js';
  import { BrowserStream } from './browser-stream.svelte';

  let { directory, name, expanded }: { directory: Directory; name: string; expanded: boolean } = $props();
  const stream = new BrowserStream();
  const live = $derived(!!stream.frame);
  let visible = $state(typeof document !== 'undefined' && !document.hidden);
  let canvas: HTMLCanvasElement;
  let enlarged = $state<HTMLCanvasElement>();

  $effect(() => {
    if (!visible) return;
    const source = directory;
    return stream.open(canvas, name, (browser) => openBrowserSocket(source, browser, 'preview'));
  });

  $effect(() => {
    if (live) stream.send({ type: 'config', maxFps: expanded ? 5 : 2 });
  });

  $effect(() => {
    if (!enlarged || !stream.frame) return;
    const width = Math.min(canvas.width, 840);
    const height = Math.round((width * canvas.height) / canvas.width);
    if (enlarged.width !== width) enlarged.width = width;
    if (enlarged.height !== height) enlarged.height = height;
    enlarged.getContext('2d')?.drawImage(canvas, 0, 0, width, height);
  });
</script>

<svelte:document onvisibilitychange={() => (visible = !document.hidden)} />

{#snippet heading(text: string)}
  <span class="text-foreground flex h-[22px] shrink-0 items-center gap-1.5 px-2.5 text-[11px] font-medium">
    <span class="size-1.5 shrink-0 rounded-full {live ? 'bg-emerald-500' : 'bg-muted-foreground'}"></span>
    <span class="min-w-0 flex-1 truncate">{text}</span>
    <ArrowUpRight class="text-muted-foreground size-3.5" />
  </span>
{/snippet}

{@render heading(directory.names.length > 1 || (directory.children && Object.values(directory.children).includes(name)) ? name : 'Browser')}
<canvas bind:this={canvas} class="min-h-0 w-full flex-1 rounded-b-[14px] object-cover" class:hidden={!live}></canvas>
{#if !live}
  <span class="text-muted-foreground grid flex-1 place-items-center px-2 text-center text-xs">{stream.error || stream.status}</span>
{:else if expanded}
  <span class="bg-popover border-border pointer-events-none absolute bottom-[calc(100%+10px)] -left-px w-[422px] overflow-hidden rounded-[15px] border shadow-xl">
    {@render heading(stream.active?.title || name)}
    <canvas bind:this={enlarged} class="block max-h-[min(50dvh,440px)] w-full object-contain"></canvas>
  </span>
{/if}
