import type { SubagentNodeSnapshot } from '@pimote/shared';
import type { TrackedSubagent } from '#lib/stores/conversation-registry.svelte.js';

// The dashboard can scroll; a children section only shows tiles that fit.
export function agentGrid(
  count: number,
  width: number,
  height: number,
  { minWidth, minHeight, bounded = false, gap = 0 }: { minWidth: number; minHeight: number; bounded?: boolean; gap?: number },
) {
  const maxColumns = Math.floor((width + gap) / Math.max(1, minWidth + gap));
  const capacity = Math.floor((height + gap) / (minHeight + gap));
  if (bounded) {
    count = Math.min(count, maxColumns * capacity);
  }
  if (count <= 0) {
    return { tracks: 'none', spans: [], sizes: [] };
  }
  const minRows = Math.ceil(count / Math.max(1, maxColumns));
  const idealRows = count === 2 && width >= height ? 1 : Math.round(Math.sqrt((1.4 * count * height) / Math.max(width, 1)));
  const rows = Math.max(minRows, Math.min(count, idealRows, capacity));
  const short = Math.floor(count / rows);
  const long = Math.ceil(count / rows);
  const sizes = Array.from({ length: rows }, (_, i) => (i < count % rows ? long : short));
  // A common column grid keeps tiles keyed (and focused) across resizes.
  const columns = short === long ? long : short * long;
  return {
    tracks: `${sizes.map((n) => `minmax(${minHeight}px, ${n}fr)`).join(' ')} / repeat(${columns}, minmax(0, 1fr))`,
    spans: sizes.flatMap((size) => Array<number>(size).fill(columns / size)),
    sizes,
  };
}

export function isActiveSubagent(node: SubagentNodeSnapshot): boolean {
  return node.state === 'running' || node.state === 'waiting';
}

// Keep AgentTile's visible fields and LiveAgentFeed's labeled/expanded previews.
// Compact feeds depend on the measured space left after the heading and stats,
// so only shorten tall tiles that can still fit the full feed with that chrome.
function detailFloor(width: number, height: number) {
  const padding = height < 165 ? 8 : height < 280 ? 12 : Math.min(32, Math.max(14, Math.min(width, height) * 0.05));
  const fields = [190 + 2 * padding, 230, 280, 285, 340];
  if (height >= 220 && height < 268) {
    fields.push(320);
  }
  if (height >= 220) {
    fields.push(430, 580);
  }
  if (height >= 280) {
    fields.push(230 + 2 * padding);
  }
  if (height >= 340) {
    fields.push(720);
  }
  if (height >= 600) {
    fields.push(470, 560);
  }
  return {
    width: Math.max(0, ...fields.filter((threshold) => width >= threshold)),
    height: Math.min(height, width >= 470 && height >= 600 ? 600 : 420),
  };
}

export function subagentGrid(children: Array<TrackedSubagent>, width: number, height: number, narrow: boolean, hasNestedWork: boolean) {
  const active = children.filter(isActiveSubagent);
  const options = { minWidth: narrow ? 146 : 166, minHeight: 78, gap: 6, bounded: true };
  const baseline = agentGrid(active.length, width, height, options);
  if (!active.length || active.length > baseline.spans.length || hasNestedWork) {
    return { ...baseline, shown: active.slice(0, baseline.spans.length) };
  }

  const extras = children.filter((child) => child.state === 'idle' || child.state === 'errored');
  extras.sort((a, b) => Number(b.state === 'errored') - Number(a.state === 'errored') || (b.settledSequence ?? 0) - (a.settledSequence ?? 0));
  if (!extras.length) {
    return { ...baseline, shown: active };
  }

  const cells = (sizes: Array<number>) => gridCells(sizes, width, height, options);
  const floors = cells(baseline.sizes).map((cell) => detailFloor(cell.width, cell.height));
  // A balanced grid can fit even when adding just one tile would make a short row.
  const largest = agentGrid(active.length + extras.length, width, height, options);
  for (let count = largest.spans.length; count > active.length; count--) {
    const candidate = count === largest.spans.length ? largest : agentGrid(count, width, height, options);
    const slots = cells(candidate.sizes);
    if (floors.every((floor, i) => slots[i].width >= floor.width && slots[i].height >= floor.height)) {
      return { ...candidate, shown: [...active, ...extras.slice(0, count - active.length)] };
    }
  }
  return { ...baseline, shown: active };
}

// The shorter rows can hit minmax's lower bound before the longer rows do.
function gridCells(sizes: Array<number>, width: number, height: number, { gap, minHeight }: { gap: number; minHeight: number }) {
  const room = height - (sizes.length - 1) * gap;
  const count = sizes.reduce((sum, n) => sum + n, 0);
  const short = Math.min(...sizes);
  const shortRows = sizes.filter((size) => size === short).length;
  const shortHeight = Math.max(minHeight, (room * short) / count);
  return sizes.flatMap((size) => {
    const rowHeight = size === short ? shortHeight : (room - shortHeight * shortRows) / (sizes.length - shortRows);
    const cell = { width: (width + gap) / size - gap - 2, height: rowHeight - 2 };
    return Array.from({ length: size }, () => cell);
  });
}
