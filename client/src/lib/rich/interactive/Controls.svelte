<script lang="ts">
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import ChoiceList from './ChoiceList.svelte';
  import '../timeline.css';
  import type { Answer, Control } from './types.js';

  let { control, onchange }: { control: Control; onchange: (value: Answer) => void } = $props();
  const id = $props.id();
  const value = $derived(control.value.value);
  const timeline = $derived(control.kind === 'splice' ? [...control.rows, ...control.options].sort((a, b) => Number(a.time) - Number(b.time)) : []);
</script>

{#if control.kind === 'check'}
  <label class="flex min-h-10 cursor-pointer items-center gap-2 font-medium">
    <input type="checkbox" checked={value === true} class="size-4 shrink-0 cursor-pointer accent-(--link)" onchange={(event) => onchange({ value: event.currentTarget.checked })} />
    {control.title}
  </label>
{:else if control.kind === 'input'}
  <label class="block">
    <span class="font-medium">{control.title}</span>
    {#if control.multiline}
      <textarea rows="3" maxlength="2000" placeholder={control.placeholder} value={String(value ?? '')} oninput={(event) => onchange({ value: event.currentTarget.value })}
      ></textarea>
    {:else}
      <input type="text" maxlength="2000" placeholder={control.placeholder} value={String(value ?? '')} oninput={(event) => onchange({ value: event.currentTarget.value })} />
    {/if}
  </label>
{:else if control.kind === 'range'}
  <div>
    <div class="flex flex-wrap items-baseline justify-between gap-x-2 font-medium">
      <label for={id}>{control.title}</label>
      <output for={id} class="text-(--link) tabular-nums">{value}{control.unit}</output>
    </div>
    <input
      {id}
      type="range"
      min={control.min}
      max={control.max}
      step={control.step}
      value={Number(value)}
      aria-valuetext="{value}{control.unit}"
      class="block h-9 w-full min-w-0 cursor-pointer accent-(--link)"
      style:--fill={`${(100 * (Number(value) - control.min)) / (control.max - control.min)}%`}
      oninput={(event) => onchange({ value: event.currentTarget.valueAsNumber })}
    />
  </div>
{:else if control.kind === 'splice'}
  <fieldset class="min-w-0">
    <legend class="mb-3 font-medium">{control.title}</legend>
    <ol class="visual-timeline">
      {#each timeline as event (event.id)}
        {@const active = event.id === value}
        <li>
          <span class="text-muted-foreground tabular-nums">{event.time}s</span>
          {#if control.options.includes(event)}
            <button
              type="button"
              aria-label="Insert {event.label} at {event.time}s"
              aria-pressed={active}
              class="flex min-h-10 min-w-0 cursor-pointer items-center gap-2 rounded-lg bg-(--link)/5 px-2.5 py-1.5 text-start font-medium text-(--link) hover:bg-(--link)/10 aria-pressed:bg-(--link)/15"
              onclick={() => onchange({ value: active ? '' : event.id })}
            >
              {#if active}<Minus class="shrink-0" size={16} aria-hidden="true" />{:else}<Plus class="shrink-0" size={16} aria-hidden="true" />{/if}
              <span>
                {event.label}
                {#if active && event.detail}<span class="text-muted-foreground mt-1 block text-xs font-normal">{event.detail}</span>{/if}
              </span>
            </button>
          {:else}
            <div class="min-w-0 font-semibold">
              {event.label}
              {#if event.detail}<span class="text-muted-foreground mt-1 block text-xs font-normal">{event.detail}</span>{/if}
            </div>
          {/if}
        </li>
      {/each}
    </ol>
  </fieldset>
{:else}
  <ChoiceList {control} {onchange} />
{/if}

<style>
  textarea,
  input[type='text'] {
    display: block;
    margin-top: 0.375rem;
    width: 100%;
    min-width: 0;
    padding: 0.5rem 0.625rem;
    border-radius: 0.5rem;
    background: var(--surface-subtle);
    resize: vertical;
  }
  @media (forced-colors: none) {
    input[type='range'] {
      appearance: none;
      background:
        linear-gradient(to right, var(--chart-1), var(--chart-2)) left center / var(--fill) 0.375rem no-repeat,
        linear-gradient(var(--muted), var(--muted)) center / 100% 0.375rem no-repeat;
    }
    input[type='range']::-webkit-slider-thumb {
      appearance: none;
      height: 1rem;
      width: 1rem;
      background: var(--chart-2);
      border-radius: 50%;
      box-shadow: 0 0 0 2px var(--card);
    }
    input[type='range']::-moz-range-thumb {
      height: 1rem;
      width: 1rem;
      background: var(--chart-2);
      border: 0;
      border-radius: 50%;
      box-shadow: 0 0 0 2px var(--card);
    }
  }
  @media (pointer: coarse) {
    textarea,
    input[type='text'] {
      font-size: 16px;
    }
  }
</style>
