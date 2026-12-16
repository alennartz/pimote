type Point = [number, number];
export type Tile = { x: number; y: number; width: number; height: number };

const centerX = (tile: Tile) => tile.x + tile.width / 2;
const centerY = (tile: Tile) => tile.y + tile.height / 2;

// Rows can have different column counts. Only row gaps and the two outside
// columns are guaranteed to be clear all the way across the team.
function waypoints(from: Tile, to: Tile, group: Tile, gap: number): Array<Point> {
  const left = group.x + gap;
  const right = group.x + group.width - gap;
  const top = group.y + gap;
  const targetX = centerX(to);

  if (from.y < group.y) {
    const west = targetX < centerX(group);
    const start = group.x + group.width * (west ? 0.65 : 0.35);
    const entry = to.y - gap;
    const rail = west ? left : right;
    const points: Array<Point> = [
      [start, group.y],
      [start, top],
    ];
    if (entry > top + 1) {
      points.push([rail, top], [rail, entry]);
    }
    return [...points, [targetX, entry], [targetX, to.y]];
  }
  if (from.x < group.x) {
    const start = centerY(group);
    const above = centerY(to) < start;
    const edge = above ? to.y + to.height : to.y;
    const lane = edge + (above ? gap : -gap);
    return [
      [group.x, start],
      [left, start],
      [left, lane],
      [targetX, lane],
      [targetX, edge],
    ];
  }
  const sameRow = from.y === to.y;
  const adjacent = Math.abs(centerY(from) - centerY(to)) <= (from.height + to.height) / 2 + gap * 2 + 1;
  if (adjacent && !sameRow && from.x === to.x) {
    const edge = from.x;
    return [
      [edge, centerY(from)],
      [edge - gap, centerY(from)],
      [edge - gap, centerY(to)],
      [edge, centerY(to)],
    ];
  }
  if (sameRow || (adjacent && Math.abs(centerX(from) - targetX) > 64)) {
    const down = sameRow ? centerY(from) < centerY(group) : from.y < to.y;
    const edge = down ? from.y + from.height : from.y;
    const lane = edge + (down ? gap : -gap);
    const end = sameRow ? edge : lane + (down ? gap : -gap);
    return [
      [centerX(from), edge],
      [centerX(from), lane],
      [targetX, lane],
      [targetX, end],
    ];
  }

  const rail = centerX(from) + targetX <= 2 * centerX(group) ? left : right;
  function exit(tile: Tile, other: Tile): Array<Point> {
    const side = rail === left ? tile.x : tile.x + tile.width;
    if (Math.abs(side - rail) <= gap + 1) {
      return [
        [side, centerY(tile)],
        [rail, centerY(tile)],
      ];
    }
    const edge = tile.y < other.y ? tile.y + tile.height : tile.y;
    const lane = edge + (tile.y < other.y ? gap : -gap);
    return [
      [centerX(tile), edge],
      [centerX(tile), lane],
      [rail, lane],
    ];
  }
  return [...exit(from, to), ...exit(to, from).reverse()];
}

function toward([x, y]: Point, [endX, endY]: Point): Point {
  const dx = endX - x;
  const dy = endY - y;
  const scale = Math.min(0.5, 10 / Math.hypot(dx, dy));
  return [x + dx * scale, y + dy * scale];
}

export function mentionRoute(source: Tile, target: Tile, group: Tile, gap: number) {
  // Draw back toward the sender so dashes of different lengths share one animated leading edge.
  const points = target.x < group.x || target.y < group.y ? waypoints(target, source, group, gap) : waypoints(source, target, group, gap).reverse();
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const padding = 16;
  const x = Math.min(...xs) - padding;
  const y = Math.min(...ys) - padding;
  const width = Math.max(...xs) + padding - x;
  const height = Math.max(...ys) + padding - y;
  let d = `M${points[0]}`;
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const [x, y] = i === 1 ? a : toward(a, b);
    const [endX, endY] = i === points.length - 1 ? b : toward(b, a);
    if (i > 1) {
      d += ` Q${a} ${x},${y}`;
    }
    length += Math.hypot(b[0] - a[0], b[1] - a[1]);
    const dx = endX - x;
    const dy = endY - y;
    const distance = Math.hypot(dx, dy);
    // A shallow wave leaves the bright core inside even a six-pixel gutter.
    const waves = Math.floor(distance / 48);
    for (let j = 0; j < waves; j++) {
      const bend = j % 2 ? 2.2 : -2.2;
      d += ` q${dx / waves / 2 - (dy / distance) * bend},${dy / waves / 2 + (dx / distance) * bend} ${dx / waves},${dy / waves}`;
    }
    if (!waves) {
      d += ` L${endX},${endY}`;
    }
  }
  return { d, x, y, width, height, duration: Math.min(1750, 420 + length * 1.45) / 1.2, tail: Math.min(0.75, 220 / length) };
}
