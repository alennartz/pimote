<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { resolve } from '$app/paths';
  import MessagesSquare from '@lucide/svelte/icons/messages-square';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import Crosshair from '@lucide/svelte/icons/crosshair';
  import Globe from '@lucide/svelte/icons/globe';
  import KeyRound from '@lucide/svelte/icons/key-round';
  import Keyboard from '@lucide/svelte/icons/keyboard';
  import Maximize from '@lucide/svelte/icons/maximize';
  import MessageSquarePlus from '@lucide/svelte/icons/message-square-plus';
  import Monitor from '@lucide/svelte/icons/monitor';
  import MousePointer2 from '@lucide/svelte/icons/mouse-pointer-2';
  import PanelsTopLeft from '@lucide/svelte/icons/panels-top-left';
  import RotateCw from '@lucide/svelte/icons/rotate-cw';
  import Scan from '@lucide/svelte/icons/scan';
  import Smartphone from '@lucide/svelte/icons/smartphone';
  import Tablet from '@lucide/svelte/icons/tablet';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import { tick } from 'svelte';
  import BrowserSurface from './BrowserSurface.svelte';
  import { BrowserStream } from './browser-stream.svelte';
  import { annotation, feedback, type Box, type Capture, type Comment, type Target } from './feedback';
  import { forwardKey } from './input';

  let {
    conversationId,
    names,
    preferred = '',
    connect,
    deliver,
  }: {
    conversationId: string;
    names: string[];
    preferred?: string;
    connect: (name: string) => WebSocket;
    deliver: (text: string, images: string[]) => Promise<void>;
  } = $props();
  const stream = new BrowserStream();
  const presets = [
    { icon: Smartphone, label: 'Phone', width: 390, height: 844 },
    { icon: Tablet, label: 'Tablet', width: 768, height: 1024 },
    { icon: Monitor, label: 'Desktop', width: 1440, height: 900 },
  ];
  let chosen = $state('');
  const requested = $derived(chosen || preferred);
  const name = $derived(requested ? (names.includes(requested) ? requested : '') : (names[0] ?? ''));
  let editingUrl = $state<string>();
  let mode = $state<'browse' | 'element' | 'area'>('browse');
  let sizing = $state(false);
  let width = $state(1280),
    height = $state(720);
  let surface = $state<BrowserSurface>();
  let sending = $state(false);
  let notes = $state.raw<Comment[]>([]);
  let editing = $state.raw<Comment>();
  let draft = $state.raw<{ capture: Capture; choices: (Box | Target)[] }>();
  let depth = $state(0);
  let text = $state('');
  let commentBox = $state<HTMLTextAreaElement>();
  let selection = $derived(draft?.choices[depth]);
  let number = $derived((notes.at(-1)?.number ?? 0) + 1);
  let comment = $derived(draft && selection ? annotation(draft.capture, selection, number) : editing);
  let keyboard = $state<HTMLTextAreaElement>();
  let sent = $state(false);

  $effect(() => {
    void conversationId;
    return () => {
      notes = [];
      cancel();
    };
  });

  function resize(w: number, h: number) {
    stream.send({ type: 'viewport', width: Math.min(4096, Math.max(100, w)), height: Math.min(4096, Math.max(100, h)) });
    sizing = false;
  }

  function navigate(event: SubmitEvent) {
    event.preventDefault();
    const url = editingUrl?.trim();
    if (url) stream.send({ type: 'navigate', url: /^https?:\/\//i.test(url) ? url : `https://${url}` });
    (event.target as HTMLFormElement).querySelector('input')?.blur();
  }

  async function focusComment() {
    sent = false;
    await tick();
    if (!isMobileViewport()) commentBox?.focus();
  }

  function pick(capture: Capture, choices: (Box | Target)[]) {
    if (sending || comment) return;
    draft = { capture, choices };
    void focusComment();
  }

  function cancel() {
    draft = undefined;
    editing = undefined;
    text = '';
    depth = 0;
  }

  function save() {
    if (!text.trim() || !comment) return;
    const note = { ...comment, text };
    notes = editing ? notes.map((n) => (n === editing ? note : n)) : [...notes, note];
    cancel();
  }

  async function send() {
    if (sending) return;
    save();
    if (!notes.length) return;
    sending = true;
    stream.error = '';
    const batch = notes;
    try {
      const message = feedback(batch);
      await deliver(message.text, message.images);
      if (notes === batch) {
        notes = [];
        sent = true;
        mode = 'browse';
      }
    } catch (error) {
      stream.error = error instanceof Error ? error.message : 'Could not send feedback. Try again.';
    } finally {
      sending = false;
    }
  }
</script>

<div class="viewer">
  <header>
    {#if isMobileViewport()}
      <a
        class="return"
        href={resolve('/conversations/[conversationId]', { conversationId })}
        data-sveltekit-replacestate
        title="Return to conversation"
        aria-label="Return to conversation"
      >
        <MessagesSquare size={16} /> Chat
      </a>
    {/if}
    <div class="switchers">
      <label class="switch" title={name || 'Browser'}>
        <i class:live={!!stream.frame}></i><span>{name || 'Browser'}</span><ChevronDown size={14} />
        <select aria-label="Browser session" value={name} onchange={(e) => (chosen = e.currentTarget.value)}>
          {#if !name && requested}<option value="" disabled>{requested} (closed)</option>{/if}
          {#each names as item (item)}<option value={item}>{item}</option>{/each}
        </select>
      </label>
      <label class="switch" title={stream.active?.title || 'Tabs'}>
        <PanelsTopLeft size={16} /><span>{stream.active?.title || stream.url || 'Tabs'}</span><ChevronDown size={14} />
        <select aria-label="Browser tab" value={stream.active?.tabId} onchange={(e) => stream.send({ type: 'switch_tab', tabId: e.currentTarget.value })}>
          {#each stream.tabs as tab (tab.tabId)}<option value={tab.tabId}>{tab.title || tab.url || tab.tabId}</option>{/each}
        </select>
      </label>
    </div>
    <div class="nav">
      <button aria-label="Back" title="Back" onclick={() => stream.send({ type: 'back' })}><ArrowLeft size={17} /></button>
      <button aria-label="Forward" title="Forward" onclick={() => stream.send({ type: 'forward' })}><ArrowRight size={17} /></button>
      <button aria-label="Reload" title="Reload" onclick={() => stream.send({ type: 'reload' })}><RotateCw size={16} /></button>
      <form class="address" onsubmit={navigate}>
        <Globe size={14} />
        <input
          aria-label="Address"
          inputmode="url"
          placeholder="Enter URL"
          autocapitalize="off"
          autocomplete="off"
          spellcheck="false"
          value={editingUrl ?? stream.url}
          onfocus={(e) => {
            editingUrl = stream.url;
            e.currentTarget.select();
          }}
          oninput={(e) => (editingUrl = e.currentTarget.value)}
          onblur={() => (editingUrl = undefined)}
          onkeydown={(e) => {
            if (e.key === 'Escape') e.currentTarget.blur();
          }}
        />
      </form>
    </div>
    <button
      class="size"
      aria-label="Viewport size"
      title="Viewport size"
      aria-expanded={sizing}
      onclick={() => {
        sizing = !sizing;
        if (stream.frame) {
          width = stream.frame.width;
          height = stream.frame.height;
        }
      }}
    >
      <Monitor size={17} />{#if stream.frame}<span>{stream.frame.width} × {stream.frame.height}</span>{/if}<ChevronDown size={14} />
    </button>
  </header>
  {#if sizing}
    <div class="sizes">
      {#each presets as preset (preset.label)}
        <button title="{preset.width} × {preset.height}" onclick={() => resize(preset.width, preset.height)}><preset.icon size={16} />{preset.label}</button>
      {/each}
      <button
        onclick={async () => {
          sizing = false;
          await tick();
          if (!surface) return;
          const stage = surface.availableSpace();
          resize(stage.width, stage.height);
        }}
      >
        <Maximize size={15} />Fit
      </button>
      <form
        onsubmit={(e) => {
          e.preventDefault();
          resize(width, height);
        }}
      >
        <input type="number" aria-label="Width" required min="100" max="4096" bind:value={width} /> ×
        <input type="number" aria-label="Height" required min="100" max="4096" bind:value={height} />
        <button class="primary">Apply</button>
      </form>
    </div>
  {/if}
  {#if stream.error}
    <div class="error" role="alert"><span>{stream.error}</span><button aria-label="Dismiss error" onclick={() => (stream.error = '')}><X size={16} /></button></div>
  {/if}
  {#key conversationId}
    <BrowserSurface
      bind:this={surface}
      {stream}
      {name}
      {connect}
      {resize}
      {mode}
      {pick}
      selected={draft?.capture.name === name && draft.capture.url === stream.url ? selection : undefined}
    />
  {/key}
  {#if comment}
    <section class="editor">
      <div class="summary">
        <img src={comment.image} alt="Selection {comment.number}" />
        <b>{comment.number}</b><code>{comment.label}</code>
        {#if draft && draft.choices.length > 1}
          <button aria-label="Select parent" title="Select parent" disabled={depth === draft.choices.length - 1} onclick={() => depth++}><ChevronUp size={17} />Parent</button>
          <button aria-label="Select child" title="Select child" disabled={!depth} onclick={() => depth--}><ChevronDown size={17} /></button>
        {/if}
        {#if editing}<button
            aria-label="Delete comment"
            onclick={() => {
              notes = notes.filter((n) => n !== editing);
              cancel();
            }}
          >
            <Trash2 size={16} />
          </button>{/if}
        <button aria-label="Cancel comment" onclick={cancel}><X size={17} /></button>
      </div>
      <textarea
        bind:this={commentBox}
        aria-label="Comment"
        rows="2"
        placeholder="What should change here?"
        bind:value={text}
        onkeydown={(e) => {
          if (e.key === 'Escape') cancel();
          if (e.key !== 'Enter' || e.isComposing || e.shiftKey) return;
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            save();
          } else if (!isMobileViewport() && !e.altKey) {
            e.preventDefault();
            if (text.trim()) void send();
          }
        }}></textarea>
    </section>
  {:else if notes.length}
    <div class="notes pan-x">
      {#each notes as note (note.number)}
        <button
          disabled={sending}
          onclick={() => {
            editing = note;
            text = note.text;
            void focusComment();
          }}
        >
          <b>{note.number}</b><span>{note.text}</span>
        </button>
      {/each}
    </div>
  {/if}
  <footer>
    {#if !comment}
      <div class="modes">
        <button aria-label="Browse" aria-pressed={mode === 'browse'} onclick={() => (mode = 'browse')}><MousePointer2 size={16} /><span>Browse</span></button>
        <button
          aria-label="Feedback"
          aria-pressed={mode !== 'browse'}
          onclick={() => {
            mode = 'element';
            sent = false;
          }}
        >
          <MessageSquarePlus size={16} /><span>Feedback</span>
        </button>
      </div>
      {#if mode === 'browse'}
        {#if isMobileViewport()}
          <button aria-label="Show keyboard" title="Show keyboard" onclick={() => keyboard?.focus()}><Keyboard size={18} /></button>
          <textarea
            class="keyboard"
            bind:this={keyboard}
            tabindex="-1"
            aria-label="Remote typing"
            autocapitalize="off"
            autocomplete="off"
            spellcheck="false"
            onkeydown={(e) => forwardKey(e, (m) => stream.send(m))}
            onkeyup={(e) => forwardKey(e, (m) => stream.send(m))}
            oninput={(e) => {
              if (e instanceof InputEvent && e.isComposing) return;
              if (e.currentTarget.value) stream.send({ type: 'input_insert_text', text: e.currentTarget.value });
              e.currentTarget.value = '';
            }}></textarea>
        {/if}
        {#if sent}<span role="status">Feedback sent</span>{/if}
      {:else}
        <div class="modes">
          <button aria-label="Select element" title="Select element" aria-pressed={mode === 'element'} onclick={() => (mode = 'element')}>
            <Crosshair size={16} /><span>Element</span>
          </button>
          <button aria-label="Select area" title="Select area" aria-pressed={mode === 'area'} onclick={() => (mode = 'area')}><Scan size={16} /><span>Area</span></button>
        </div>
        <span class="hint">{mode === 'area' ? 'Drag around an area' : 'Pick an element'}</span>
      {/if}
    {:else}
      <button class="secondary" disabled={!text.trim()} onclick={save}>{editing ? 'Save' : 'Add comment'}</button>
    {/if}
    {#if stream.securityKey && !isMobileViewport()}
      {@const key = stream.securityKey}
      <div class="security-key">
        {#if key.state === 'available'}
          <button title="Forward a security key for one sign-in" onclick={() => stream.send({ type: 'security_key', enabled: true })}>
            <KeyRound size={16} />Use security key
          </button>
        {:else}
          <KeyRound size={16} />
          <span role="status">
            {#if key.state === 'starting'}
              Connecting security key…
            {:else if key.state === 'ready'}
              Security key ready. Start signing in.
            {:else if key.state === 'pending' && key.origin && key.url}
              Security key requested by <strong>{key.origin}</strong>
              <a href={key.url} target="_blank" rel="noopener noreferrer external">Review sign-in</a>
            {:else}
              Invalid security key request.
            {/if}
          </span>
          <button aria-label="Cancel security key forwarding" onclick={() => stream.send({ type: 'security_key', enabled: false })}>Cancel</button>
        {/if}
      </div>
    {/if}
    {#if notes.length || comment}
      <button class="primary send" disabled={sending || (!!comment && !text.trim())} onclick={send}>
        {sending ? 'Sending…' : `Send ${notes.length + (draft ? 1 : 0)}`}<ArrowUp size={16} />
      </button>
    {/if}
  </footer>
</div>

<style>
  .viewer {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    min-height: 0;
    background: var(--background);
    color: var(--foreground);
    font-size: 13px;
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
    container-type: inline-size;
  }
  header,
  footer,
  .nav,
  .switchers,
  .switch,
  .modes,
  .security-key,
  form,
  button,
  .sizes,
  .notes,
  .summary,
  .error {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  header,
  footer,
  .notes,
  .sizes,
  .error {
    padding: 7px 10px;
  }
  header,
  .sizes {
    border-bottom: 1px solid var(--border);
  }
  footer,
  .editor,
  .notes {
    border-top: 1px solid var(--border);
  }
  button,
  .switch {
    position: relative;
    cursor: pointer;
    justify-content: center;
    flex-shrink: 0;
    min-height: 34px;
    min-width: 32px;
    border-radius: 8px;
    padding: 0 8px;
    font-weight: 500;
    white-space: nowrap;
  }
  button:not(:disabled):hover,
  .switch:hover,
  .secondary {
    background: var(--surface-hover);
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .return {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: 38px;
    padding: 0 8px;
    border-radius: 8px;
    background: var(--surface-subtle);
    font-weight: 600;
    flex-shrink: 0;
  }
  .return:hover {
    background: var(--surface-hover);
  }
  .switchers {
    max-width: 36%;
  }
  .switch {
    min-width: 44px;
    flex-shrink: 1;
    gap: 7px;
  }
  .switch:first-child {
    font-weight: 600;
  }
  .switch:last-child {
    background: var(--surface-subtle);
  }
  .switch span,
  .notes span,
  code {
    white-space: nowrap;
    text-overflow: ellipsis;
    overflow: hidden;
  }
  .switch :global(svg),
  i {
    flex-shrink: 0;
  }
  i {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--status-reconnecting);
  }
  i.live {
    background: var(--status-connected);
  }
  select {
    position: absolute;
    inset: 0;
    width: 100%;
    opacity: 0;
    cursor: pointer;
  }
  .nav,
  .address {
    flex: 1;
    gap: 1px;
  }
  .address {
    background: var(--surface-sunken);
    margin-inline: 5px;
    padding: 0 10px;
    gap: 8px;
    border-radius: 18px;
    color: var(--muted-foreground);
  }
  input {
    min-width: 0;
    height: 34px;
    outline: none;
    color: var(--foreground);
  }
  .address input {
    width: 100%;
  }
  .sizes {
    flex-wrap: wrap;
    justify-content: center;
  }
  .sizes input {
    width: 78px;
    padding: 5px;
    border-radius: 6px;
    background: var(--surface-sunken);
  }
  .switch:focus-within,
  .address:focus-within,
  .sizes input:focus,
  .editor textarea:focus {
    outline: 2px solid var(--ring);
  }
  .size,
  .sizes {
    font-variant-numeric: tabular-nums;
  }
  footer {
    gap: 10px;
    color: var(--muted-foreground);
  }
  footer:has(.security-key) {
    flex-wrap: wrap;
  }
  .security-key {
    margin-left: auto;
    overflow-wrap: anywhere;
    color: var(--foreground);
  }
  .security-key a {
    margin-left: 5px;
    white-space: nowrap;
    color: var(--link);
    font-weight: 600;
    text-decoration: underline;
  }
  .modes {
    background: var(--surface-sunken);
    padding: 3px;
    border-radius: 11px;
  }
  .modes button[aria-pressed='true'] {
    background: var(--background);
    color: var(--foreground);
    box-shadow: 0 1px 4px var(--border);
  }
  .keyboard {
    opacity: 0;
    position: fixed;
    bottom: 0;
    left: 0;
    width: 1px;
    height: 1px;
    font-size: 16px;
    pointer-events: none;
  }
  .send {
    margin-left: auto;
  }
  button.primary,
  button.primary:not(:disabled):hover,
  b {
    background: var(--primary);
    color: var(--primary-foreground);
  }
  .primary {
    padding-inline: 14px;
  }
  .secondary {
    color: var(--foreground);
  }
  .editor {
    padding: 6px max(10px, calc((100% - 760px) / 2));
  }
  .summary {
    padding-bottom: 6px;
  }
  .summary img {
    width: 62px;
    height: 44px;
    object-fit: contain;
    background: var(--surface-sunken);
    border: 1px solid var(--border);
    border-radius: 5px;
  }
  code,
  .error span {
    flex: 1;
  }
  b {
    display: inline-grid;
    place-items: center;
    border-radius: 50%;
    width: 21px;
    height: 21px;
    font-size: 12px;
    flex-shrink: 0;
  }
  .editor textarea {
    display: block;
    width: 100%;
    padding: 7px 10px;
    border-radius: 9px;
    border: 1px solid var(--border);
    resize: none;
    font-size: 14px;
  }
  .notes button {
    max-width: min(250px, 75%);
    background: var(--surface-subtle);
  }
  .error {
    background: var(--error-surface);
    color: var(--error-foreground);
    overflow-wrap: anywhere;
  }
  @container (max-width: 800px) {
    header {
      flex-wrap: wrap;
      padding: 5px;
    }
    .switchers {
      max-width: none;
      flex: 1;
    }
    .nav {
      order: 3;
      flex-basis: 100%;
    }
    .hint {
      display: none;
    }
    .modes button {
      min-height: 36px;
    }
  }
  @container (max-width: 570px) {
    footer {
      gap: 5px;
      padding: 6px;
    }
    .modes {
      gap: 1px;
    }
    .modes button {
      min-width: 38px;
    }
    .modes button[aria-pressed='false'] span,
    .modes + .modes span {
      display: none;
    }
    .editor textarea,
    input {
      font-size: 16px;
    }
    .sizes {
      gap: 2px;
    }
    .sizes button {
      padding: 0 5px;
    }
  }
  @container (max-width: 360px) {
    .size span,
    .modes button span {
      display: none;
    }
  }
</style>
