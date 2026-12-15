<script lang="ts">
  import { untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { BrowserStream, InspectionReply } from './browser-stream.svelte';
  import { type Box, type Capture, type Point, type Target, rectangle, snapshot } from './feedback';
  import { forwardKey, mouse, position } from './input';

  let {
    name,
    connect,
    resize,
    stream,
    mode,
    selected,
    pick,
  }: {
    name: string;
    connect: (name: string) => WebSocket;
    resize: (width: number, height: number) => void;
    stream: BrowserStream;
    mode: 'browse' | 'element' | 'area';
    selected?: Box;
    pick: (capture: Capture, choices: (Box | Target)[]) => void;
  } = $props();
  let canvas: HTMLCanvasElement;
  let stage: HTMLDivElement;
  export function availableSpace() {
    return { width: stage.clientWidth, height: stage.clientHeight };
  }
  let width = $state(0),
    height = $state(0);
  let frame = $derived(stream.frame);
  let scale = $derived(frame ? Math.min(width / frame.width, height / frame.height) : 0);
  let viewportWidth = $derived(frame ? frame.width / frame.pageScaleFactor : 0);
  let viewportHeight = $derived(frame ? frame.height / frame.pageScaleFactor : 0);
  let hover = $state.raw<Target>();
  let drag = $state.raw<{ start: Point; end: Point }>();
  let overlay = $derived(drag ? rectangle(drag.start, drag.end) : (hover ?? selected));
  const touches = new SvelteMap<number, Point>();
  let request = 0;
  let pending: Capture | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let latest: Point | undefined;

  let initialFit = $state(true);
  $effect(() => {
    const browser = name;
    initialFit = true;
    return untrack(() => stream.open(canvas, browser, connect, inspect));
  });
  $effect(() => {
    if (initialFit && frame && width && height) {
      initialFit = false;
      resize(width, height);
    }
  });
  let source = $derived(JSON.stringify([mode, name, stream.active?.tabId, stream.url, !!frame]));
  $effect(() => {
    void source;
    return () => {
      request++;
      pending = undefined;
      clearHover();
      drag = undefined;
      touches.clear();
    };
  });

  function inspect(result: InspectionReply) {
    if (result.id !== request || mode !== 'element') return;
    const capture = pending;
    pending = undefined;
    if (result.type === 'error') {
      if (capture) stream.error = result.message;
      return;
    }
    if (!capture) {
      hover = result.elements[0];
      return;
    }
    if (result.elements.length === 0) {
      stream.error = 'No element here. Try selecting an area.';
      return;
    }
    const { url, title, scrollX, scrollY } = result;
    pick({ ...capture, url, title, scrollX, scrollY }, result.elements);
  }

  function clearHover() {
    clearTimeout(hoverTimer);
    hoverTimer = undefined;
    hover = undefined;
    if (!pending) request++;
  }

  function showHover(point: Point) {
    if (pending || selected) return;
    latest = point;
    hoverTimer ??= setTimeout(() => {
      hoverTimer = undefined;
      stream.send({ type: 'inspect', id: ++request, ...latest });
    }, 90);
  }

  function capture(): Capture {
    return {
      name,
      tabId: stream.active?.tabId,
      url: stream.url,
      title: stream.active?.title ?? '',
      scrollX: frame!.scrollX,
      scrollY: frame!.scrollY,
      width: viewportWidth,
      height: viewportHeight,
      snapshot: snapshot(canvas),
    };
  }

  function pointer(event: PointerEvent) {
    if (!frame || selected) return;
    const point = position(canvas, frame, event);
    if (!point) return;
    const down = event.type === 'pointerdown';
    const up = event.type === 'pointerup';
    const cancel = event.type === 'pointercancel';
    if (down) {
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
    }
    if (mode === 'browse') {
      if (event.pointerType === 'touch') {
        if (!down && !touches.has(event.pointerId)) return;
        if (up || cancel) touches.delete(event.pointerId);
        else touches.set(event.pointerId, point);
        stream.send({
          type: 'input_touch',
          eventType: down ? 'touchStart' : up ? 'touchEnd' : cancel ? 'touchCancel' : 'touchMove',
          touchPoints: [...touches].map(([id, pos]) => ({ id, ...pos })),
        });
      } else {
        stream.send(mouse(event, point, down ? 'mousePressed' : up || cancel ? 'mouseReleased' : 'mouseMoved'));
      }
      return;
    }
    if (!event.isPrimary) return;
    if (mode === 'area') {
      if (down) drag = { start: point, end: point };
      else if (cancel) drag = undefined;
      else if (drag && up) {
        const box = rectangle(drag.start, point);
        drag = undefined;
        if (box.width && box.height) pick(capture(), [box]);
      } else if (drag) drag = { start: drag.start, end: point };
    } else if (up && event.button === 0) {
      clearHover();
      pending = capture();
      stream.send({ type: 'inspect', id: ++request, ...point });
    } else if (!down && !cancel) showHover(point);
  }

  function wheel(event: WheelEvent) {
    event.preventDefault();
    if (!frame || selected) return;
    const point = position(canvas, frame, event);
    if (!point) return;
    clearHover();
    const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewportHeight : 1;
    stream.send({ ...mouse(event, point, 'mouseWheel'), button: 'none', deltaX: event.deltaX * multiplier, deltaY: event.deltaY * multiplier });
  }

  function key(event: KeyboardEvent) {
    if (frame && mode === 'browse') forwardKey(event, (message) => stream.send(message));
  }
</script>

<div class="stage" bind:this={stage} bind:clientWidth={width} bind:clientHeight={height}>
  {#if !frame}<span role="status">{stream.status}</span>{/if}
  <div class="screen" class:invisible={!frame} style:width="{(frame?.width ?? 0) * scale}px" style:height="{(frame?.height ?? 0) * scale}px">
    <canvas
      bind:this={canvas}
      tabindex={mode === 'browse' ? 0 : -1}
      aria-label="Remote browser"
      class:picking={mode !== 'browse'}
      onpointerdown={pointer}
      onpointermove={pointer}
      onpointerup={pointer}
      onpointercancel={pointer}
      onpointerleave={clearHover}
      oncontextmenu={(event) => event.preventDefault()}
      onwheel={wheel}
      onkeydown={key}
      onkeyup={key}
      onpaste={(event) => {
        event.preventDefault();
        const text = event.clipboardData?.getData('text/plain');
        if (text && mode === 'browse') stream.send({ type: 'input_insert_text', text });
      }}
    ></canvas>
    {#if frame && overlay}
      <div
        class="selection"
        style:left="{(overlay.x / viewportWidth) * 100}%"
        style:top="{(overlay.y / viewportHeight) * 100}%"
        style:width="{(overlay.width / viewportWidth) * 100}%"
        style:height="{(overlay.height / viewportHeight) * 100}%"
      ></div>
      {#if hover}<code>{hover.selector}</code>{/if}
    {/if}
  </div>
</div>

<style>
  .stage {
    flex: 1;
    min-height: 0;
    display: grid;
    place-items: center;
    overflow: hidden;
    background: var(--surface-sunken);
    color: var(--muted-foreground);
  }
  .screen {
    position: relative;
    overflow: hidden;
    box-shadow:
      0 0 0 1px var(--border),
      0 6px 32px color-mix(in srgb, var(--shadow-color) 12%, transparent);
  }
  .invisible {
    display: none;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
    touch-action: none;
    user-select: none;
    outline-offset: -2px;
  }
  .picking {
    cursor: crosshair;
  }
  .selection {
    pointer-events: none;
    position: absolute;
    background: color-mix(in srgb, var(--link) 15%, transparent);
    outline: 2px solid var(--link);
    outline-offset: -1px;
  }
  code {
    pointer-events: none;
    position: absolute;
    bottom: 6px;
    left: 6px;
    max-width: 96%;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    padding: 4px 8px;
    border-radius: 5px;
    color: var(--primary-foreground);
    background: var(--primary);
  }
</style>
