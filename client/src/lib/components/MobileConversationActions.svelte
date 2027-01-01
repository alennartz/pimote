<script lang="ts">
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import Clock from '@lucide/svelte/icons/clock';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import OctagonX from '@lucide/svelte/icons/octagon-x';
  import { rotationGesture } from './rotation-gesture.js';

  type Action = () => void;
  let {
    onabort,
    hold,
    onlock,
    onpark,
    onparking,
    parkLabel,
    locked,
    parked,
  }: {
    onabort?: Action;
    hold?: { label: string; pressed: boolean; icon: typeof Clock; disabled: boolean; run: Action };
    onlock?: Action;
    onpark?: Action;
    onparking: Action;
    parkLabel: string;
    locked: boolean;
    parked: boolean;
  } = $props();

  const id = $props.id();
  const actions = $derived(
    [
      { kind: 'abort', label: 'Abort', icon: OctagonX, run: onabort },
      { kind: 'lock', label: locked ? 'Unlock conversation' : 'Lock conversation', icon: locked ? Lock : LockOpen, run: onlock, pressed: locked },
      { kind: 'park', label: parked ? 'Unpark conversation' : parkLabel, icon: Clock, run: onpark, pressed: parked },
      ...(hold ? [{ kind: 'hold', ...hold }] : []),
    ].filter((action) => action.run),
  );
  let expanded = $state(false);

  function dismissOutside(stack: HTMLElement) {
    function outside(event: Event) {
      if (event.target instanceof Node && !stack.contains(event.target)) expanded = false;
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !expanded) return;
      event.preventDefault();
      event.stopPropagation();
      if (stack.contains(document.activeElement)) stack.querySelector('button')?.focus({ preventScroll: true });
      expanded = false;
    }
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', outside);
      window.removeEventListener('keydown', escape, true);
    };
  }
</script>

{#if actions.length}
  <div data-rotation-controls class="relative z-10 flex flex-col-reverse gap-2" {@attach expanded ? dismissOutside : undefined}>
    {#each actions as action, i (action.kind)}
      {#if i === 0 || expanded}
        {@const more = i === 0 && actions.length > 1}
        {@const options = action.kind === 'park' && !parked}
        {@const hint = options ? 'for parking options' : more && !expanded ? 'for more actions' : null}
        <button
          type="button"
          class="focus-visible:ring-ring relative flex size-11 touch-none items-center justify-center rounded-full shadow-lg select-none [-webkit-touch-callout:none] focus-visible:ring-2 {action.kind ===
          'abort'
            ? 'bg-destructive text-primary-foreground active:bg-destructive/70'
            : 'bg-popover border-border text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground border'}"
          disabled={action.kind === 'hold' && hold?.disabled}
          aria-label={action.label}
          title={action.label}
          aria-describedby={hint ? `${id}-hint` : undefined}
          aria-expanded={more ? expanded : undefined}
          aria-haspopup={options ? 'dialog' : undefined}
          aria-pressed={action.pressed}
          onpointerdown={(event) => event.preventDefault()}
          onclick={() => {
            expanded = false;
            action.run?.();
          }}
          {@attach rotationGesture('action', () => {
            if (more) expanded = true;
            if (options) {
              expanded = false;
              onparking();
            }
          })}
        >
          {#if options || action.kind === 'hold'}
            <span class="bg-popover border-border text-foreground absolute right-full mr-2 rounded-md border px-2 py-1 text-xs whitespace-nowrap shadow-sm">{action.label}</span>
          {/if}
          {#if hint}
            <span class="sr-only" id="{id}-hint">Swipe up, hold or press Arrow Up {hint}</span>
            <ChevronUp class="absolute top-0.5 size-3" />
          {/if}
          <action.icon class={hint ? 'mt-1.5 size-[18px]' : 'size-5'} />
        </button>
      {/if}
    {/each}
  </div>
{/if}
