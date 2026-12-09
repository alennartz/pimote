<script lang="ts">
  import { onDestroy } from 'svelte';
  import { resolve } from '$app/paths';
  import type { AntigravityClientFrame, AntigravityServerFrame } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import { StickToBottom } from '#lib/stick-to-bottom.svelte.js';

  let { folder }: { folder: string | null } = $props();
  let socket: WebSocket | null = null;
  let phase = $state<'idle' | 'starting' | 'ready' | 'responding'>('idle');
  let status = $state('Not started.');
  let sessionId = $state('');
  let prompt = $state('');
  type Tool = { id: string; title?: string; status?: string };
  let permissions = $state<Extract<AntigravityServerFrame, { type: 'permission' }>[]>([]);
  let turns = $state<{ prompt: string; reply: string; tools: Tool[] }[]>([]);
  let scrollElement = $state<HTMLElement>();
  let contentElement = $state<HTMLElement>();
  new StickToBottom({ scrollElement: () => scrollElement, contentElement: () => contentElement });

  function end(message: string) {
    const ws = socket;
    socket = null;
    ws?.close();
    phase = 'idle';
    status = message;
    sessionId = '';
    permissions = [];
  }

  function receive(data: string) {
    try {
      const frame: AntigravityServerFrame = JSON.parse(data);
      switch (frame.type) {
        case 'ready':
          if (phase !== 'starting' || typeof frame.sessionId !== 'string') break;
          sessionId = frame.sessionId;
          phase = 'ready';
          status = 'Ready for a prompt.';
          return;
        case 'text':
          if (phase !== 'responding' || typeof frame.text !== 'string') break;
          turns[turns.length - 1].reply += frame.text;
          return;
        case 'tool': {
          if (phase !== 'responding' || typeof frame.id !== 'string') break;
          if (frame.title !== undefined && typeof frame.title !== 'string') break;
          if (frame.status !== undefined && typeof frame.status !== 'string') break;
          const tools = turns[turns.length - 1].tools;
          const tool = tools.find((entry) => entry.id === frame.id);
          if (tool) {
            tool.title = frame.title ?? tool.title;
            tool.status = frame.status ?? tool.status;
          } else {
            tools.push({ id: frame.id, title: frame.title, status: frame.status });
          }
          return;
        }
        case 'permission':
          if (phase !== 'responding' || typeof frame.id !== 'string' || typeof frame.title !== 'string' || typeof frame.details !== 'string') break;
          permissions = [...permissions.filter((request) => request.id !== frame.id), frame];
          return;
        case 'done':
          if (phase !== 'responding' || typeof frame.reason !== 'string') break;
          permissions = [];
          phase = 'ready';
          status = `Ready for a prompt. Last response: ${frame.reason}.`;
          return;
        case 'error':
          if (typeof frame.message !== 'string') break;
          end(`Session ended: ${frame.message}`);
          return;
      }
    } catch {
      // Malformed and unexpected frames both end this session.
    }
    end('Session ended: unexpected response from Antigravity.');
  }

  function start() {
    if (!folder || socket) return;
    turns = [];
    phase = 'starting';
    status = 'Starting session…';
    try {
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${location.host}/ws/antigravity?folder=${encodeURIComponent(folder)}`);
      socket = ws;
      ws.onmessage = (event) => {
        if (socket === ws) receive(event.data);
      };
      ws.onerror = () => {
        if (socket === ws) end('Disconnected. Could not reach Antigravity.');
      };
      ws.onclose = (event) => {
        if (socket === ws) end(event.reason ? `Disconnected: ${event.reason}` : 'Disconnected. The session has ended.');
      };
    } catch {
      end('Could not connect to Antigravity.');
    }
  }

  function send(frame: AntigravityClientFrame): boolean {
    if (socket?.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify(frame));
        return true;
      } catch {
        // The socket can close before the browser delivers its close event.
      }
    }
    end('Disconnected. Could not send to Antigravity.');
    return false;
  }

  function answer(id: string, allow: boolean) {
    if (phase !== 'responding' || !permissions.some((request) => request.id === id)) return;
    if (send({ type: 'permission', id, allow })) permissions = permissions.filter((request) => request.id !== id);
  }

  function sendPrompt(event: SubmitEvent) {
    event.preventDefault();
    if (phase !== 'ready' || !prompt.trim() || !send({ type: 'prompt', text: prompt })) return;
    turns.push({ prompt, reply: '', tools: [] });
    phase = 'responding';
    status = 'Waiting for the response to finish…';
    prompt = '';
  }

  onDestroy(() => end('Session stopped.'));
</script>

<svelte:window onpagehide={() => end('Session stopped.')} />

<main class="bg-background text-foreground flex h-dvh flex-col">
  <div class="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-4 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
    <header class="space-y-2">
      <a href={resolve('/')} data-sveltekit-reload class="text-muted-foreground text-sm underline">Back to folders</a>
      <h1 class="text-xl font-semibold">Antigravity</h1>
      {#if folder}
        <p class="font-mono text-sm break-all">{folder}</p>
      {:else}
        <p>Choose a folder from the dashboard.</p>
      {/if}
      <p class="text-muted-foreground text-sm">This session ends when you leave or disconnect. Starting a new session clears this conversation.</p>
    </header>
    <div class="flex flex-wrap items-center gap-3">
      {#if phase === 'idle'}
        <Button onclick={start} disabled={!folder}>Start session</Button>
      {:else}
        <Button variant="outline" onclick={() => end('Session stopped.')}>Stop session</Button>
      {/if}
      <p role="status" class="text-sm break-words">{permissions.length ? 'Antigravity needs your permission.' : status}</p>
    </div>
    {#if sessionId}<p class="text-muted-foreground text-xs break-all">Session: {sessionId}</p>{/if}
    <section aria-label="Conversation" class="border-border min-h-0 flex-1 overflow-y-auto border-y" bind:this={scrollElement}>
      <div class="space-y-4 py-3" bind:this={contentElement}>
        {#each turns as turn, index (index)}
          <article>
            <h2 class="text-muted-foreground text-sm font-medium">You</h2>
            <p class="break-words whitespace-pre-wrap">{turn.prompt}</p>
            <h2 class="text-muted-foreground mt-2 text-sm font-medium">Antigravity</h2>
            {#each turn.tools as tool (tool.id)}
              <p class="text-muted-foreground text-xs break-words">Tool: {tool.title ?? 'Unnamed tool'}{tool.status ? ` (${tool.status})` : ''}</p>
            {/each}
            <p class="break-words whitespace-pre-wrap">{turn.reply}</p>
          </article>
        {/each}
        {#each permissions as request (request.id)}
          <section class="border-border space-y-2 rounded-md border p-3" aria-label={`Permission for ${request.title}`}>
            <h2 class="font-medium break-words">Permission requested: {request.title}</h2>
            <p class="text-sm break-words whitespace-pre-wrap">{request.details}</p>
            <div class="flex flex-wrap gap-2">
              <Button onclick={() => answer(request.id, true)}>Allow once</Button>
              <Button variant="outline" onclick={() => answer(request.id, false)}>Deny</Button>
            </div>
          </section>
        {/each}
      </div>
    </section>
    <form onsubmit={sendPrompt} class="flex flex-col items-start gap-2">
      <label for="antigravity-prompt" class="text-sm font-medium">Prompt</label>
      <textarea id="antigravity-prompt" rows="2" disabled={phase !== 'ready'} bind:value={prompt} class="border-input bg-background max-h-32 w-full rounded-md border p-2"
      ></textarea>
      <Button type="submit" disabled={phase !== 'ready' || !prompt.trim()}>Send prompt</Button>
    </form>
  </div>
</main>
