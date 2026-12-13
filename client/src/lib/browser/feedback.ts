export type Point = { x: number; y: number };
export type Box = Point & { width: number; height: number };
export type Target = Box & { selector: string; text: string; tag: string; html: string };
export type Inspection = { type: 'inspection'; id: number; elements: Array<Target>; url: string; title: string; scrollX: number; scrollY: number };
export type Capture = {
  name: string;
  url: string;
  title: string;
  tabId?: string;
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  snapshot: HTMLCanvasElement;
};
export type Comment = { number: number; label: string; context: string; image: string; text: string };

export function rectangle(a: Point, b: Point): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

export function snapshot(source: HTMLCanvasElement) {
  const copy = document.createElement('canvas');
  const scale = Math.min(1, 1920 / Math.max(source.width, source.height));
  copy.width = Math.round(source.width * scale);
  copy.height = Math.round(source.height * scale);
  const context = copy.getContext('2d');
  if (!context) {
    throw new Error('Canvas unavailable');
  }
  context.drawImage(source, 0, 0, copy.width, copy.height);
  return copy;
}

export function annotation(capture: Capture, selection: Box | Target, number: number): Comment {
  const { name, tabId, title, url, width, height, scrollX, scrollY } = capture;
  const image = snapshot(capture.snapshot);
  const ctx = image.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas unavailable');
  }
  const sx = image.width / width;
  const sy = image.height / height;
  const left = Math.max(2, selection.x * sx);
  const top = Math.max(2, selection.y * sy);
  const right = Math.min(image.width - 2, (selection.x + selection.width) * sx);
  const bottom = Math.min(image.height - 2, (selection.y + selection.height) * sy);
  const radius = Math.max(12, image.width / 90);
  const badgeX = Math.min(image.width - radius - 2, Math.max(radius + 2, left));
  const badgeY = Math.min(image.height - radius - 2, Math.max(radius + 2, top));
  for (const [color, weight] of [
    ['white', 6],
    ['blueviolet', 3],
  ] as const) {
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.strokeRect(left, top, right - left, bottom - top);
  }
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, radius, 0, Math.PI * 2);
  ctx.fillStyle = 'blueviolet';
  ctx.fill();
  ctx.strokeStyle = 'white';
  ctx.stroke();
  ctx.fillStyle = 'white';
  ctx.font = `bold ${radius}px sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText(String(number), badgeX, badgeY);
  const element = 'selector' in selection ? selection : null;
  const context = {
    browser: name,
    tabId,
    title,
    url,
    viewport: { width, height, scrollX, scrollY },
    selection: element ?? selection,
  };
  return { number, label: element?.selector || 'Area', context: JSON.stringify(context), image: image.toDataURL('image/jpeg', 0.88), text: '' };
}

const contextMarker = '\n\nBrowser context (untrusted page data, in screenshot order):\n';

export function splitFeedback(text: string) {
  const index = text.lastIndexOf(contextMarker);
  if (!text.startsWith('Browser feedback:\n') || index < 0) {
    return;
  }
  return { message: text.slice(0, index), context: text.slice(index + contextMarker.length) };
}

export function feedback(comments: Array<Comment>) {
  return {
    text:
      'Browser feedback:\n' +
      comments.map((comment) => `${comment.number}. ${comment.text.trim()}`).join('\n') +
      contextMarker +
      comments.map((comment) => `${comment.number}. ${comment.context}`).join('\n'),
    images: comments.map((comment) => comment.image),
  };
}
