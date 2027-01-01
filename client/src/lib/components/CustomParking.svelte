<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { on } from 'svelte/events';
  import type { RotationPark } from '@pimote/shared';
  import { durationLabel, parkingShortcut, parseMinutes } from './parking-duration.js';
  import { Calendar, TimeField } from 'bits-ui';
  import { getLocalTimeZone, Time, today, toCalendarDateTime, type DateValue } from '@internationalized/date';
  import CalendarIcon from '@lucide/svelte/icons/calendar';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Clock from '@lucide/svelte/icons/clock';
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left';
  import InfinityIcon from '@lucide/svelte/icons/infinity';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';

  let { onpark, calendar = $bindable(false) }: { onpark: (park: RotationPark) => void; calendar?: boolean } = $props();
  const control = 'bg-muted hover:bg-accent grid h-[46px] min-w-[46px] cursor-pointer place-items-center rounded-lg px-1.5 md:h-8 md:min-w-0';
  let duration = $state('');
  let input = $state<HTMLInputElement>();
  let calendarButton = $state<HTMLButtonElement>();
  const total = $derived(parseMinutes(duration));
  const shortcut = $derived(total > 0 && Number.isFinite(new Date(Date.now() + total * 60_000).getTime()) ? parkingShortcut(total) : undefined);

  function submitDuration(event: SubmitEvent) {
    event.preventDefault();
    if (shortcut) {
      onpark(shortcut.park());
      return;
    }
    input?.setCustomValidity('Enter a duration, e.g. 45m or 1h 30m');
    input?.reportValidity();
  }

  async function back() {
    calendar = false;
    await tick();
    calendarButton?.focus();
  }

  function calendarKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    void back();
  }

  const zone = getLocalTimeZone();
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let now = $state(Date.now());
  let date = $state<DateValue>(today(zone).add({ days: 1 }));
  let time = $state<Time | undefined>(new Time(9));

  onMount(() => {
    const timer = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(timer);
  });

  const preview = $derived.by(() => {
    if (!time) return;
    const local = toCalendarDateTime(date, time).toDate(zone);
    if (local.getHours() !== time.hour || local.getMinutes() !== time.minute || local.getTime() <= now) return;
    return local.getTime();
  });

  function submitDate(event: SubmitEvent) {
    event.preventDefault();
    now = Date.now();
    if (preview) onpark({ kind: 'until', at: preview });
  }
</script>

{#if !calendar}
  <form onsubmit={submitDuration} class="flex shrink-0 items-center gap-[7px] text-[15px] md:gap-[5px] md:text-[13px] [&_svg]:size-5 md:[&_svg]:size-4">
    <Clock class="text-muted-foreground mx-1 hidden md:block" />
    {#each [30, 120] as minutes (minutes)}
      {@const preset = parkingShortcut(minutes)}
      <button type="button" class={[control, 'md:flex-1', minutes === 120 && 'max-[360px]:hidden']} aria-label={preset.label} onclick={() => onpark(preset.park())}>
        {durationLabel(minutes)}
      </button>
    {/each}
    <div class="bg-background focus-within:ring-ring flex h-[46px] min-w-0 flex-[3.5] items-center rounded-lg pl-2 focus-within:ring-2 md:h-8">
      <input
        aria-label="Duration"
        placeholder="1h 30m"
        class="h-full min-w-0 flex-1 text-base outline-none md:text-[13px]"
        bind:this={input}
        bind:value={duration}
        oninput={(event) => event.currentTarget.setCustomValidity('')}
        spellcheck={false}
        autocomplete="off"
      />
      <button type="submit" class="text-primary grid size-11 shrink-0 cursor-pointer place-items-center md:size-8" aria-label={shortcut?.label ?? 'Park for duration'}>
        <CornerDownLeft />
      </button>
    </div>
    <button
      type="button"
      class={[control, 'md:w-[33px]']}
      bind:this={calendarButton}
      aria-label="Park until a date and time"
      title="Park until a date and time"
      onclick={() => (calendar = true)}
    >
      <CalendarIcon />
    </button>
    <button type="button" class={[control, 'md:w-[33px]']} aria-label="Until I unpark" title="Until I unpark" onclick={() => onpark({ kind: 'manual' })}><InfinityIcon /></button>
  </form>
{:else}
  <form {@attach (form) => on(form, 'keydown', calendarKey)} onsubmit={submitDate} class="flex shrink-0 flex-col gap-3 text-sm">
    <Calendar.Root
      type="single"
      initialFocus
      bind:value={date}
      preventDeselect
      minValue={today(zone)}
      calendarLabel="Return date"
      weekdayFormat="short"
      locale={navigator.language}
    >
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
    <p aria-live="polite" class={preview ? 'text-muted-foreground' : 'text-destructive'}>
      {#if preview}Returns {format.format(preview)}{:else}Choose a valid future date and time.{/if}
    </p>
    <div class="flex gap-2">
      <Button variant="outline" class="h-12" onclick={back}><ChevronLeft /> Back</Button>
      <Button type="submit" class="h-12 flex-1" disabled={!preview}>Park conversation</Button>
    </div>
  </form>
{/if}
