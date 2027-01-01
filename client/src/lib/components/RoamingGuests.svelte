<script lang="ts">
  import { onMount } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { isTeamConversationId } from '@pimote/shared';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { getConversationDisplayName } from '#lib/conversation-summary.js';
  import Users from '@lucide/svelte/icons/users';
  import X from '@lucide/svelte/icons/x';

  type Profile = { id: string; name: string; color: string; visits: string[]; icon: string; custom?: string };
  type Point = { x: number; y: number };
  type Visit = { location: string; text: string; recipient?: string };
  type Visitor = Profile & { location: string; speech?: Visit; pending?: Visit; point?: Point & { size: number; width: number; flip: boolean; resident: boolean } };
  let layer: HTMLDivElement;
  let dialog: HTMLDialogElement;
  let picker = $state<HTMLInputElement>();
  let chosen = $state<Visitor>();
  let board = $state('');
  let visitors = $state<Visitor[]>([]);
  let dots = $state<Array<Point & { visitor: Visitor }>>([]);
  let flash = $state('');
  let beam = $state<{ path: string; color: string }>();
  let error = $state('');
  const timers = new SvelteSet<ReturnType<typeof setTimeout>>();
  function later(fn: () => void, ms: number) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  }

  function locate() {
    const grid = layer.parentElement!;
    const origin = layer.getBoundingClientRect();
    dots = [];
    const slot = (id: string, name: string) => grid.querySelector(`[data-${name}="${CSS.escape(id)}"]`)?.getBoundingClientRect();
    for (const visitor of visitors) {
      for (const id of visitor.visits) {
        const presence = slot(id, 'presence');
        if (!presence) continue;
        const peers = visitors.filter((v) => v.visits.includes(id));
        dots.push({ visitor, x: presence.left - origin.left + 5 + peers.indexOf(visitor) * 13, y: presence.top - origin.top });
      }
      const id = visitor.location;
      const resident = slot(id, 'resident');
      const area = resident ?? slot(id, 'visit');
      if (!area) {
        visitor.point = undefined;
        continue;
      }
      const size = resident ? area.width : area.height < 74 || area.width < 310 ? 38 : 50;
      const shared = visitors.filter((v) => v.visits.includes(id));
      const flip = shared.length > 1 && visitor.id === shared[0].id;
      const inset = resident ? area.width / 2 : size / 2 + 10;
      visitor.point = {
        x: area.left - origin.left + (flip ? inset : area.width - inset),
        y: area.top - origin.top + area.height / 2 - (resident ? 0 : 5),
        size,
        width: Math.min(290, area.width - (size + 26) * shared.length),
        flip,
        resident: !!resident,
      };
    }
  }

  function deliver(visitor: Visitor, visit: Visit) {
    if (visitor.speech) {
      visitor.pending = visit;
      return;
    }
    visitor.speech = visit;
    if (!visit.recipient) visitor.location = visit.location;
    locate();
    if (visit.recipient) {
      const from = visitor.point;
      const to = visitors.find((v) => v.id === visit.recipient)?.point;
      if (from && to) {
        const bend = Math.min(75, Math.abs(to.x - from.x) / 4);
        beam = { path: `M ${from.x} ${from.y} Q ${(from.x + to.x) / 2} ${(from.y + to.y) / 2 - bend} ${to.x} ${to.y}`, color: visitor.color };
        later(() => {
          flash = visit.recipient!;
          beam = undefined;
        }, 1550);
        later(() => {
          flash = '';
        }, 2400);
      }
    }
    later(() => {
      visitor.speech = undefined;
      const next = visitor.pending;
      visitor.pending = undefined;
      if (next && !document.hidden) deliver(visitor, next);
    }, 3500);
  }

  onMount(() => {
    const controller = new AbortController();
    const observer = new ResizeObserver(locate);
    void fetch('/__roaming', { signal: controller.signal })
      .then((r) => r.json())
      .then((data: { board: string; profiles: Profile[] }) => {
        board = data.board;
        visitors = data.profiles.map((p) => ({ ...p, location: p.visits[0] }));
        observer.observe(layer);
        for (const el of layer.parentElement!.querySelectorAll('[data-visit],[data-resident]')) observer.observe(el);
        locate();
      })
      .catch((reason) => {
        if (!controller.signal.aborted) console.error('Could not load demo Agents', reason);
      });
    const off = connection.onEvent((event) => {
      if (event.type !== 'message_end' || event.message.author?.kind !== 'agent' || event.message.display === false || document.hidden) return;
      const speaker = visitors.find((v) => v.id === event.message.author?.id);
      const text = event.message.content.find((part) => part.type === 'text')?.text;
      if (!speaker || !text) return;
      const team = isTeamConversationId(event.conversationId);
      const recipient = team ? visitors.find((v) => text.startsWith(`@${v.id} `))?.id : undefined;
      if (team ? !recipient : !speaker.visits.includes(event.conversationId)) return;
      deliver(speaker, { location: event.conversationId, text, recipient });
    });
    return () => {
      controller.abort();
      observer.disconnect();
      off();
      timers.forEach(clearTimeout);
      for (const v of visitors) if (v.custom) URL.revokeObjectURL(v.custom);
    };
  });

  async function loadIcon(file: File, visitor: Visitor) {
    if (!file.name.toLowerCase().endsWith('.svg') || file.size > 512000) {
      error = 'Choose an SVG under 500 KB.';
      return;
    }
    const image = new Image();
    const url = URL.createObjectURL(new Blob([file], { type: 'image/svg+xml' }));
    image.src = url;
    try {
      await image.decode();
      if (visitor.custom) URL.revokeObjectURL(visitor.custom);
      visitor.custom = url;
      error = '';
    } catch {
      URL.revokeObjectURL(url);
      error = 'Could not display this SVG.';
    }
  }
</script>

<div class="overlay" bind:this={layer}>
  {#each dots as dot (dot)}
    <span class="presence" style:left="{dot.x}px" style:top="{dot.y}px" style:--tone={dot.visitor.color}></span>
  {/each}
  {#if beam}
    <svg class="beam" aria-hidden="true" style:color={beam.color}>
      <path d={beam.path} fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" pathLength="100" />
    </svg>
  {/if}
  {#each visitors as visitor (visitor.id)}
    {@const p = visitor.point}
    {#if p}
      <div class="visitor" style:--tone={visitor.color} style:--size="{p.size}px" style:transform="translate({p.x}px,{p.y}px)" class:resident={p.resident}>
        <button
          class:flash={flash === visitor.id}
          aria-label="{visitor.name} activity"
          onclick={() => {
            chosen = visitor;
            error = '';
            dialog.showModal();
          }}
        >
          <img alt="" src={visitor.custom ?? visitor.icon} />
          {#if !p.resident}<span>{visitor.name}</span>{/if}
        </button>
        {#if visitor.speech && p.width > 70}
          {#key visitor.speech}
            <div class="bubble" class:flip={p.flip} style:max-width="{p.width}px">
              {#if visitor.speech.recipient}<small><Users size={12} />{board} · Team board</small>{/if}
              <span>{visitor.speech.text}</span>
            </div>
          {/key}
        {/if}
      </div>
    {/if}
  {/each}
</div>
<dialog bind:this={dialog} class="bg-card text-card-foreground border-border m-auto w-80 max-w-[95vw] rounded-xl border p-4 shadow-lg backdrop:bg-black/40">
  {#if chosen}
    <div class="mb-4 flex items-center gap-3 text-base font-semibold">
      <img alt="" class="size-10 rounded-full" src={chosen.custom ?? chosen.icon} />{chosen.name}<button
        class="ml-auto cursor-pointer p-2"
        aria-label="Close"
        onclick={() => dialog.close()}
      >
        <X size={18} />
      </button>
    </div>
    {#each chosen.visits as id (id)}
      <div class="flex items-center gap-2 py-1.5">
        <i class="bg-status-streaming size-2 rounded-full"></i>{chosen.id === id ? 'Direct chat' : getConversationDisplayName(conversationRegistry.conversations[id])}
      </div>
    {/each}
    <input
      type="file"
      accept=".svg,image/svg+xml"
      class="hidden"
      bind:this={picker}
      onchange={(event) => {
        const input = event.currentTarget;
        if (input.files?.[0] && chosen) void loadIcon(input.files[0], chosen);
        input.value = '';
      }}
    />
    <button class="bg-muted mt-4 cursor-pointer rounded-md px-3 py-2" onclick={() => picker?.click()}>Import SVG</button>
    {#if error}<div role="alert">{error}</div>{/if}
  {/if}
</dialog>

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
  .presence {
    position: absolute;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--tone);
    transform: translate(-50%, -50%);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--tone) 15%, transparent);
  }
  .visitor {
    position: absolute;
    left: 0;
    top: 0;
    transition: transform 720ms cubic-bezier(0.34, 0.04, 0.24, 1.06);
    z-index: 13;
  }
  .visitor button {
    pointer-events: auto;
    cursor: pointer;
    position: absolute;
    transform: translate(-50%, -50%);
    width: var(--size);
    height: var(--size);
    border-radius: 50%;
  }
  .visitor img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    border: 2px solid var(--tone);
    border-radius: 50%;
    background: var(--card);
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--tone) 17%, transparent),
      0 3px 9px #0002;
  }
  .visitor button span {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    top: calc(100% + 3px);
    font-size: 10px;
    font-weight: 600;
    line-height: 13px;
    color: color-mix(in srgb, var(--tone) 72%, var(--foreground));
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
    box-shadow: 0 4px 16px #0001;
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
  small {
    display: flex;
    gap: 5px;
    align-items: center;
    color: color-mix(in srgb, var(--tone) 66%, var(--foreground));
    font-weight: 600;
    font-size: 11px;
  }
  .beam path {
    stroke-dasharray: 14 120;
    filter: drop-shadow(0 0 5px currentColor);
    animation: fly 1s 0.55s linear both;
  }
  .flash {
    animation: shine 800ms both;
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
