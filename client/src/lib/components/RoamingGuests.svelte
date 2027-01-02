<script lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import type { LiveAgentEvent } from '@pimote/shared';
  import Users from '@lucide/svelte/icons/users';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { conversationEntry } from '#lib/agents/directory.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import * as Dialog from './ui/dialog/index.js';
  import { agentHue, type LiveVisits, type Visit } from './live-visits.svelte.js';
  import type { Entry } from './rotation-view.js';

  type Tile = { entry: Entry; guests: Visit[] };
  type Person = { agentId: string; name: string };
  type Point = { x: number; y: number };
  type Face = Person & Point & { resident: boolean; size: number; flip: boolean; width: number; post?: LiveAgentEvent };
  let { tiles, playback }: { tiles: Tile[]; playback: LiveVisits } = $props();
  let layer: HTMLDivElement;
  let slots = $state.raw(new Map<string, DOMRect>());
  let selected = $state<Person>();
  let group = $state<string>();

  // Measure the actual root panels, not the outer tiles: a subagent grid can
  // take the bottom or the right side, and its size changes independently.
  $effect(() => {
    const panels = new Map(Array.from(layer.parentElement!.querySelectorAll<HTMLElement>('[data-visit],[data-resident]'), (el) => [el.dataset.visit ?? el.dataset.resident, el]));
    const anchors = tiles.map(({ entry }) => panels.get(entry.id));
    function measure() {
      const origin = layer.getBoundingClientRect();
      const next = new SvelteMap<string, DOMRect>();
      for (const el of anchors) {
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        next.set((el.dataset.visit ?? el.dataset.resident)!, new DOMRect(rect.left - origin.left, rect.top - origin.top, rect.width, rect.height));
      }
      slots = next;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(layer);
    for (const el of anchors) if (el) observer.observe(el);
    measure();
    return () => observer.disconnect();
  });

  const residents = $derived.by(() => {
    const people = new SvelteMap<string, Person>();
    for (const { entry } of tiles) {
      if (!entry.agentChat) continue;
      const local = conversationEntry(entry.id);
      people.set(entry.id, { agentId: local?.id ?? entry.id, name: local?.name ?? entry.name });
    }
    return people;
  });
  const travelers = $derived.by(() => {
    const people = new SvelteMap<string, Visit>();
    for (const { guests } of tiles) {
      for (const guest of guests) {
        if (!people.has(guest.agentId) || playback.lastHost.get(guest.agentId) === guest.conversationId) people.set(guest.agentId, guest);
      }
    }
    return Map.groupBy(people.values(), (guest) => guest.conversationId);
  });
  const layout = $derived.by(() => {
    const faces: Face[] = [];
    const overflow: Array<Point & { id: string; count: number }> = [];
    for (const [id, person] of residents) {
      const rect = slots.get(id);
      if (!rect) continue;
      faces.push({
        ...person,
        resident: true,
        size: rect.width,
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        flip: true,
        width: Math.max(0, layer.clientWidth - rect.right - 28),
      });
    }
    for (const [id, people] of travelers) {
      const area = slots.get(id);
      if (!area) continue;
      const size = area.height < 74 || area.width < 310 ? 38 : 50;
      const available = area.width - 90;
      const extra = people.length > 1 && people.length * (size + 24) > available ? 36 : 0;
      const capacity = Math.max(1, Math.floor((available - extra) / (size + 24)));
      const shown = people.toSorted((a, b) => Number(playback.playing.has(b.agentId)) - Number(playback.playing.has(a.agentId))).slice(0, capacity);
      const y = area.y + area.height / 2 - 6;
      if (extra) overflow.push({ id, count: people.length - shown.length, x: area.x + 14, y });
      const width = Math.min(290, area.width - extra - shown.length * (size + 24));
      // Keep the speaker on an edge with room for one readable bubble.
      const flip = shown.length > 1 && people.indexOf(shown[0]) === 0;
      for (const [i, person] of shown.entries()) {
        const inset = 10 + size / 2 + Math.max(0, i - 1) * (size + 24);
        const x = (i === 0 ? flip : !flip) ? area.x + extra + inset : area.right - inset;
        faces.push({ ...person, x, y, size, width: i === 0 ? width : 0, flip, resident: false });
      }
    }
    // The fixed identity in a direct chat is an endpoint only when the
    // Agent has no floating face in a coding conversation.
    const endpoints = new Map(faces.map((face) => [face.agentId, face]));
    const beams: Array<{ key: string; path: string; hue: number }> = [];
    const arriving = new SvelteMap<string, string>();
    for (const post of playback.playing.values()) {
      const from = endpoints.get(post.agentId);
      if (!from) continue;
      if (post.type === 'guest_reply') {
        if (travelers.get(post.conversationId)?.some((guest) => guest.agentId === post.agentId) && !from.resident) from.post = post;
        continue;
      }
      for (const { agentId } of post.recipients) {
        const to = endpoints.get(agentId);
        if (!to || from === to) continue;
        from.post = post;
        const bend = Math.min(75, Math.abs(to.x - from.x) / 4);
        const path = `M ${from.x} ${from.y} Q ${(from.x + to.x) / 2} ${(from.y + to.y) / 2 - bend} ${to.x} ${to.y}`;
        const key = JSON.stringify([post.conversationId, post.entryId, agentId]);
        beams.push({ key, path, hue: agentHue(from.agentId) });
        arriving.set(agentId, key);
      }
    }
    return { faces, overflow, beams, arriving, endpoints };
  });
  const active = $derived(
    tiles.filter(
      ({ entry, guests }) => (residents.get(entry.id)?.agentId === selected?.agentId && entry.agentChat) || guests.some((g) => g.agentId === selected?.agentId && g.running),
    ),
  );
  function close() {
    selected = undefined;
    group = undefined;
  }
</script>

<div class="overlay" bind:this={layer}>
  {#each layout.beams as beam (beam.key)}
    <svg class="beam live-agent-tone" aria-hidden="true" style:--agent-hue={beam.hue}>
      <path d={beam.path} fill="none" stroke="var(--tone)" stroke-width="4" stroke-linecap="round" pathLength="100" />
    </svg>
  {/each}
  {#each layout.faces as face ((face.resident ? 'resident:' : 'visitor:') + face.agentId)}
    {@const arrival = layout.endpoints.get(face.agentId) === face && layout.arriving.get(face.agentId)}
    <div
      class="visitor live-agent-tone"
      style:--agent-hue={agentHue(face.agentId)}
      style:--size="{face.size}px"
      style:transform="translate({face.x}px,{face.y}px)"
      class:resident={face.resident}
    >
      <button aria-label="{face.name} activity" title={face.name} onclick={() => (selected = face)}>
        <ParticipantIcon id={face.agentId} class="size-full rounded-full">
          {#snippet fallback()}<strong>{face.name.slice(0, 1).toUpperCase()}</strong>{/snippet}
        </ParticipantIcon>
        {#if !face.resident}<span>{face.name}</span>{/if}
        {#if arrival}{#key arrival}<i class="flash"></i>{/key}{/if}
      </button>
      {#if face.post && face.width > 70}
        {#key face.post}
          <div class="bubble" class:flip={face.flip} style:max-width="{Math.min(290, face.width)}px">
            {#if face.post.type === 'team_exchange'}<small><Users size={12} />{face.post.boardName} · Team board</small>{/if}
            <span>{face.post.text}</span>
          </div>
        {/key}
      {/if}
    </div>
  {/each}
  {#each layout.overflow as extra (extra.id)}
    <button class="more" style:left="{extra.x}px" style:top="{extra.y}px" aria-label="Show all visiting Agents" onclick={() => (group = extra.id)}>+{extra.count}</button>
  {/each}
</div>
{#if selected || group}
  <Dialog.Root
    open
    onOpenChange={(open) => {
      if (!open) close();
    }}
  >
    <Dialog.Content class="max-w-sm">
      <Dialog.Header>
        <Dialog.Title class="flex items-center gap-3 pr-6">
          {#if selected}<ParticipantIcon id={selected.agentId} class="size-9 rounded-full" />{selected.name}{:else}Visiting Agents{/if}
        </Dialog.Title>
      </Dialog.Header>
      <div>
        {#if selected}
          {#each active as { entry } (entry.id)}
            <button
              class="hover:bg-accent flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left"
              onclick={() => {
                close();
                rotation.select(entry.id);
              }}
            >
              <i class="bg-status-streaming size-2 shrink-0 rounded-full"></i>
              <span class="truncate">{entry.agentChat ? 'Direct chat' : entry.name}</span><ArrowUpRight size={15} class="ml-auto" />
            </button>
          {/each}
          {#if conversationDirectory.agents.some((agent) => agent.id === selected?.agentId)}
            <button
              class="hover:bg-accent mt-2 w-full rounded-lg border px-3 py-2"
              onclick={() => {
                if (selected) homeNavigation.dialog = { kind: 'agent', id: selected.agentId };
                close();
              }}
            >
              Agent settings
            </button>
          {/if}
        {:else if group}
          {#each travelers.get(group) ?? [] as guest (guest.agentId)}
            <button class="hover:bg-accent flex min-h-11 w-full items-center gap-3 rounded-lg px-2" onclick={() => (selected = guest)}>
              <ParticipantIcon id={guest.agentId} class="size-6 rounded-full" />{guest.name}
            </button>
          {/each}
        {/if}
      </div>
    </Dialog.Content>
  </Dialog.Root>
{/if}

<style>
  .overlay,
  .beam {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    z-index: 12;
    overflow: visible;
  }
  .visitor {
    position: absolute;
    left: 0;
    top: 0;
    transition: transform 720ms cubic-bezier(0.34, 0.04, 0.24, 1.06);
    z-index: 13;
  }
  .visitor button,
  .more {
    pointer-events: auto;
    cursor: pointer;
    position: absolute;
    transform: translate(-50%, -50%);
    border-radius: 50%;
    background: color-mix(in srgb, var(--tone, var(--foreground)) 18%, var(--card));
    display: grid;
    place-items: center;
  }
  .more {
    font-size: 12px;
    width: 32px;
    height: 32px;
  }
  .visitor button {
    width: var(--size);
    height: var(--size);
    border: 2px solid var(--tone);
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--tone) 17%, transparent),
      0 3px 9px color-mix(in srgb, var(--shadow-color) 75%, transparent);
  }
  .visitor button span {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    top: calc(100% + 4px);
    font-size: 10px;
    font-weight: 600;
    line-height: 13px;
    color: color-mix(in srgb, var(--tone) 72%, var(--foreground));
    max-width: calc(var(--size) + 22px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .bubble {
    position: absolute;
    right: calc(var(--size) / 2 + 14px);
    transform: translateY(-50%);
    background: color-mix(in srgb, var(--tone) 13%, var(--card));
    border: 1px solid color-mix(in srgb, var(--tone) 52%, var(--card));
    border-radius: 15px;
    width: max-content;
    line-height: 1.35;
    font-size: 13px;
    padding: 8px 12px;
    box-shadow: 0 4px 16px color-mix(in srgb, var(--shadow-color) 37%, transparent);
    animation: talk 3.5s both;
  }
  .bubble span {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .bubble::after {
    content: '';
    position: absolute;
    top: calc(50% - 5px);
    right: -6px;
    width: 10px;
    height: 10px;
    transform: rotate(45deg);
    background: inherit;
    border-right: inherit;
    border-top: inherit;
  }
  .bubble.flip {
    left: calc(var(--size) / 2 + 14px);
    right: auto;
  }
  .bubble.flip::after {
    left: -6px;
    right: auto;
    transform: rotate(-135deg);
  }
  .resident .bubble {
    transform: translateY(10px);
  }
  .resident .bubble::after {
    display: none;
  }
  small {
    display: flex;
    gap: 5px;
    align-items: center;
    color: color-mix(in srgb, var(--tone) 66%, var(--foreground));
    font-weight: 600;
    font-size: 11px;
    overflow-wrap: anywhere;
  }
  .beam path {
    stroke-dasharray: 14 120;
    filter: drop-shadow(0 0 5px currentColor);
    animation: fly 1s 0.55s linear both;
  }
  .flash {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    animation: shine 800ms 1.45s both;
  }
  @keyframes fly {
    from {
      stroke-dashoffset: 14;
    }
    to {
      stroke-dashoffset: -100;
    }
  }
  @keyframes shine {
    40% {
      box-shadow: 0 0 22px 7px var(--tone);
    }
  }
  @keyframes talk {
    0%,
    17%,
    100% {
      opacity: 0;
    }
    24%,
    91% {
      opacity: 1;
    }
  }
  @media (max-width: 760px) {
    .bubble {
      font-size: 12px;
      padding: 6px 9px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .visitor {
      transition: none;
    }
    .bubble,
    .flash {
      animation: none;
    }
    .beam {
      display: none;
    }
  }
</style>
