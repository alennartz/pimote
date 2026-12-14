export function agentGrid(count: number, rows: number, minHeight: number) {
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
