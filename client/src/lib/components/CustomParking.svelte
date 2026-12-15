<script lang="ts">
  import { onMount } from 'svelte';
  import { Calendar, TimeField } from 'bits-ui';
  import { getLocalTimeZone, Time, today, toCalendarDateTime, type DateValue } from '@internationalized/date';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  let { onpark, back }: { onpark: (at: number) => void; back: () => void } = $props();
  const zone = getLocalTimeZone();
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let now = $state(Date.now());
  const modes = ['For', 'Until'] as const;
  let mode = $state<(typeof modes)[number]>('For');
  let date = $state<DateValue>(today(zone).add({ days: 1 }));
  let time = $state<Time | undefined>(new Time(9));
  let duration = $state('1h 30m');
  let days = $state('0');
  let hours = $state('1');
  let minutes = $state('30');
  let input = $state<HTMLInputElement | null>(null);

  onMount(() => {
    input?.select();
    const timer = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(timer);
  });

  function durationMinutes(days = '', hours = '', minutes = '') {
    if (![days, hours, minutes].every((value) => /^\d*$/.test(value))) return 0;
    return Number(days) * 1440 + Number(hours) * 60 + Number(minutes);
  }

  function parseMinutes(text: string) {
    const value = text.trim();
    if (/^\d+$/.test(value)) return Number(value);
    const parts = /^(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/i.exec(value);
    return parts ? durationMinutes(parts[1], parts[2], parts[3]) : 0;
  }

  function durationLabel(total: number) {
    const d = Math.floor(total / 1440);
    const h = Math.floor((total % 1440) / 60);
    const m = total % 60;
    return [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ');
  }

  const total = $derived(isMobileViewport() ? durationMinutes(days, hours, minutes) : parseMinutes(duration));

  function returnTime(start: number) {
    if (mode === 'For') {
      const at = start + total * 60_000;
      return total > 0 && Number.isFinite(new Date(at).getTime()) ? at : undefined;
    }
    if (!time) return;
    const local = toCalendarDateTime(date, time).toDate(zone);
    if (local.getHours() !== time.hour || local.getMinutes() !== time.minute || local.getTime() <= start) return;
    return local.getTime();
  }

  const preview = $derived(returnTime(now));

  function submit(event: SubmitEvent) {
    event.preventDefault();
    now = Date.now();
    if (preview) onpark(preview);
  }
</script>

<form onsubmit={submit} class="flex shrink-0 flex-col gap-3 text-sm">
  <div class="bg-muted flex gap-1 rounded-lg p-1">
    {#each modes as option (option)}
      <Button
        variant="ghost"
        class="aria-pressed:bg-popover aria-pressed:text-foreground text-muted-foreground h-10 flex-1 aria-pressed:shadow-sm md:h-9"
        aria-pressed={mode === option}
        onclick={() => (mode = option)}
      >
        {option}
      </Button>
    {/each}
  </div>
  {#if mode === 'For'}
    {#if isMobileViewport()}
      <div class="flex gap-2">
        <label class="min-w-0 flex-1">Days<Input class="mt-1 h-11" inputmode="numeric" onfocus={(event) => event.currentTarget.select()} bind:value={days} /></label>
        <label class="min-w-0 flex-1">Hours<Input class="mt-1 h-11" inputmode="numeric" onfocus={(event) => event.currentTarget.select()} bind:value={hours} /></label>
        <label class="min-w-0 flex-1">Minutes<Input class="mt-1 h-11" inputmode="numeric" onfocus={(event) => event.currentTarget.select()} bind:value={minutes} /></label>
      </div>
    {:else}
      <div>
        <label>Duration<Input class="mt-1 h-11" bind:ref={input} bind:value={duration} spellcheck={false} autocomplete="off" /></label>
        <p class="text-muted-foreground mt-1.5 text-xs">Try 45m, 1h 30m or 2d. Numbers alone mean minutes.</p>
      </div>
    {/if}
  {:else}
    <Calendar.Root type="single" bind:value={date} preventDeselect minValue={today(zone)} calendarLabel="Return date" weekdayFormat="short" locale={navigator.language}>
      {#snippet children({ months, weekdays })}
        <Calendar.Header class="flex items-center justify-between">
          <Calendar.PrevButton class={buttonVariants({ variant: 'ghost', class: 'size-10' })}><ChevronLeft /></Calendar.PrevButton>
          <Calendar.Heading class="font-medium" />
          <Calendar.NextButton class={buttonVariants({ variant: 'ghost', class: 'size-10' })}><ChevronRight /></Calendar.NextButton>
        </Calendar.Header>
        <Calendar.Grid class="w-full table-fixed text-center">
          <Calendar.GridHead>
            <Calendar.GridRow>
              {#each weekdays as day (day)}
                <Calendar.HeadCell class="text-muted-foreground h-7 text-xs font-normal">{day}</Calendar.HeadCell>
              {/each}
            </Calendar.GridRow>
          </Calendar.GridHead>
          <Calendar.GridBody>
            {#each months[0].weeks as week (week[0].toString())}
              <Calendar.GridRow>
                {#each week as day (day.toString())}
                  <Calendar.Cell date={day} month={months[0].value}>
                    <Calendar.Day
                      class="hover:bg-accent focus-visible:ring-ring data-today:ring-border data-selected:bg-primary data-selected:text-primary-foreground mx-auto grid h-10 max-w-11 cursor-pointer place-items-center rounded-lg tabular-nums outline-none focus-visible:ring-2 data-disabled:pointer-events-none data-disabled:opacity-35 data-outside-month:invisible data-today:ring-1 md:h-9"
                    />
                  </Calendar.Cell>
                {/each}
              </Calendar.GridRow>
            {/each}
          </Calendar.GridBody>
        </Calendar.Grid>
      {/snippet}
    </Calendar.Root>
    <TimeField.Root bind:value={time} locale={navigator.language}>
      <div class="flex items-center justify-between">
        <TimeField.Label>Local time</TimeField.Label>
        <TimeField.Input class="border-input dark:bg-input/30 flex h-11 items-center rounded-lg border px-3 text-base tabular-nums">
          {#snippet children({ segments })}
            {#each segments as segment, i (i)}
              <TimeField.Segment part={segment.part} class="focus:bg-primary focus:text-primary-foreground rounded px-0.5 outline-none">{segment.value}</TimeField.Segment>
            {/each}
          {/snippet}
        </TimeField.Input>
      </div>
    </TimeField.Root>
  {/if}
  <p aria-live="polite" class={preview ? 'text-muted-foreground' : 'text-destructive'}>
    {#if preview}Returns {format.format(preview)}{:else if mode === 'For'}Enter a duration of at least one minute.{:else}Choose a valid future date and time.{/if}
  </p>
  <div class="flex gap-2">
    <Button variant="outline" class="h-12" onclick={back}><ChevronLeft /> Back</Button>
    <Button type="submit" class="h-12 flex-1" disabled={!preview}>{mode === 'For' && preview ? `Park for ${durationLabel(total)}` : 'Park session'}</Button>
  </div>
</form>
