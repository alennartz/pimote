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
    return { tracks: 'none', spans: [] };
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
  };
}
