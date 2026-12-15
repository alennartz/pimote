<script lang="ts">
  import type { TimelineData } from './cards.js';

  let { data }: { data: TimelineData } = $props();
</script>

<figure class="my-3 [overflow-wrap:anywhere]">
  {#if data.title}<figcaption class="mb-2 font-semibold">{data.title}</figcaption>{/if}
  <ol aria-label={data.title ?? 'Timeline'}>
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

<style>
  figure {
    container-type: inline-size;
  }

  figure ol {
    list-style: none;
    padding: 0;
    margin: 0;
  }

  figure li {
    position: relative;
    margin: 0;
    padding-left: 1.5em;
  }

  li:not(:last-child) {
    padding-bottom: 1em;
  }

  li:not(:last-child)::before {
    content: '';
    position: absolute;
    left: 0.5em;
    top: 0.75em;
    height: 100%;
    border-left: 1px solid var(--border);
  }

  li::after {
    content: '';
    position: absolute;
    left: 0.25em;
    top: 0.5em;
    width: 0.55em;
    height: 0.55em;
    background: var(--link);
    border-radius: 50%;
  }

  @container (min-width: 26rem) {
    li {
      display: grid;
      grid-template-columns: 24% 1fr;
      gap: 1em;
    }
  }
</style>
