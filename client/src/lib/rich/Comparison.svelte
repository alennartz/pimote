<script lang="ts">
  import type { ComparisonData } from './cards.js';

  let { data }: { data: ComparisonData } = $props();
</script>

<div class="my-3 overflow-x-auto [overflow-wrap:anywhere]">
  <table aria-label={data.title ?? 'Comparison'} style:min-width="{(data.columns.length + 1) * 6}em">
    {#if data.title}<caption class="mb-2 text-left font-semibold">{data.title}</caption>{/if}
    <thead>
      <tr>
        <td></td>
        {#each data.columns as column, index (index)}
          <th scope="col">{column}</th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each data.rows as row, index (index)}
        <tr>
          <th scope="row">{row.label}</th>
          {#each row.values as value, i (i)}
            <td>{typeof value === 'boolean' ? (value ? 'Yes' : 'No') : value}</td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  div table {
    table-layout: fixed;
    width: 100%;
    font-variant-numeric: tabular-nums;
  }

  tr > :first-child {
    position: sticky;
    left: 0;
    background: var(--surface-raised);
    box-shadow: 1px 0 var(--border);
  }
</style>
