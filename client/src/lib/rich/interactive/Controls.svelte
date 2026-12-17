<script lang="ts">
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import ChoiceList from './ChoiceList.svelte';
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
      oninput={(event) => onchange({ value: event.currentTarget.valueAsNumber })}
    />
  </div>
{:else if control.kind === 'splice'}
  <fieldset class="min-w-0">
    <legend class="mb-1 font-medium">{control.title}</legend>
    {#each timeline as event (event.id)}
      {@const active = event.id === value}
      <div class="flex items-center gap-2">
        <span class="text-muted-foreground w-12 shrink-0 text-right text-xs tabular-nums">{event.time}s</span>
        {#if control.options.includes(event)}
          <button
            type="button"
            aria-label="Insert {event.label} at {event.time}s"
            aria-pressed={active}
            class="hover:bg-accent my-1 flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md border border-dashed border-(--link) px-2 py-1.5 text-start text-(--link) aria-pressed:border-solid aria-pressed:bg-(--link)/10"
            onclick={() => onchange({ value: active ? '' : event.id })}
          >
            {#if active}<Minus class="shrink-0" size={16} aria-hidden="true" />{:else}<Plus class="shrink-0" size={16} aria-hidden="true" />{/if}
            <span>
              {event.label}
              {#if active && event.detail}<span class="text-muted-foreground block text-xs">{event.detail}</span>{/if}
            </span>
          </button>
        {:else}
          <span class="min-w-0 flex-1 border-s-2 py-1.5 ps-3">
            {event.label}
            {#if event.detail}<span class="text-muted-foreground block text-xs">{event.detail}</span>{/if}
          </span>
        {/if}
      </div>
    {/each}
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
    border: 1px solid var(--input);
    border-radius: 0.375rem;
    background: var(--background);
    resize: vertical;
  }
  @media (pointer: coarse) {
    textarea,
    input[type='text'] {
      font-size: 16px;
    }
  }
</style>
