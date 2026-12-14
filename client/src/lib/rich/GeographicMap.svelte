<script lang="ts">
  import WorldOutline from './WorldOutline.svelte';
  import type { MapData } from './cards.js';

  let { data }: { data: MapData } = $props();
  let selected = $state<number>();
</script>

<figure class="my-3 [overflow-wrap:anywhere]">
  {#if data.title}<figcaption class="mb-2 font-semibold">{data.title}</figcaption>{/if}
  <svg viewBox="-190 -100 380 200" role="img" aria-label={data.title ?? 'World map'}>
    <path class="gridlines" d="M-180 -60H180 M-180 -30H180 M-180 0H180 M-180 30H180 M-180 60H180 M-120 -90V90 M-60 -90V90 M0 -90V90 M60 -90V90 M120 -90V90" />
    <WorldOutline />
    {#each data.markers as marker, index (index)}
      <g opacity={selected === undefined ? 1 : 0.35} transform="translate({marker.lon} {-marker.lat})">
        <title>{marker.label}</title>
        {@render pin(index)}
      </g>
    {/each}
    {#if selected !== undefined && data.markers[selected]}
      {@const marker = data.markers[selected]}
      <g class="selected" transform="translate({marker.lon} {-marker.lat}) scale(1.35)">
        {@render pin(selected)}
      </g>
    {/if}
  </svg>
  <div class="locations">
    {#each data.markers as marker, index (index)}
      <button type="button" aria-pressed={selected === index} onclick={() => (selected = selected === index ? undefined : index)}>
        <span>{index + 1}</span>
        <span>
          {marker.label}
          <small class="text-muted-foreground block text-xs tabular-nums">{marker.lat}°, {marker.lon}°</small>
        </span>
      </button>
    {/each}
  </div>
</figure>

{#snippet pin(index: number)}
  <circle r="6.5" />
  <text text-anchor="middle" y="2.6" font-size={index === 99 ? 5 : 8}>{index + 1}</text>
{/snippet}

<style>
  svg {
    width: 100%;
    background: var(--surface-sunken);
    border-radius: 0.5em;
  }

  .gridlines {
    stroke: var(--border);
    stroke-width: 0.35;
  }

  circle {
    fill: var(--primary);
    stroke: var(--surface-sunken);
  }

  text {
    fill: var(--primary-foreground);
    font-weight: 600;
  }

  .selected circle {
    stroke: var(--link);
    stroke-width: 1.5;
  }

  .locations {
    margin-top: 0.4em;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 12em), 1fr));
    gap: 0.25em;
  }

  button {
    display: flex;
    gap: 0.6em;
    align-items: center;
    border-radius: 0.4em;
    text-align: left;
    padding: 0.4em;
    cursor: pointer;
  }

  button:hover,
  button[aria-pressed='true'] {
    background: var(--surface-hover);
  }

  button span:first-child {
    flex: none;
    width: 2em;
    line-height: 2;
    text-align: center;
    font-size: 0.8em;
    border-radius: 50%;
    background: var(--primary);
    color: var(--primary-foreground);
  }
</style>
