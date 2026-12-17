<script lang="ts">
  import type { TimelineData } from './cards.js';
  import './timeline.css';

  let { data }: { data: TimelineData } = $props();
</script>

<figure class="my-3 [overflow-wrap:anywhere]">
  {#if data.title}<figcaption class="mb-2 font-semibold">{data.title}</figcaption>{/if}
  <ol class="visual-timeline" aria-label={data.title ?? 'Timeline'}>
    {#each data.events as event, index (index)}
      <li>
        <span class="text-muted-foreground text-sm tabular-nums">{event.date}</span>
        <div>
          <strong>{event.title}</strong>
          {#if event.description}<div class="whitespace-pre-line">{event.description}</div>{/if}
        </div>
      </li>
    {/each}
  </ol>
</figure>
