export const MAX_LINE_POINTS = 512;

interface VisualItem {
  label: string;
  value: number | string;
  delta?: string;
}

export type InlineVisual = { title: string; unit?: string } & (
  { type: 'metrics'; items: Array<VisualItem> } | { type: 'bar' | 'line'; items: Array<VisualItem & { value: number }> }
);

export function isEmbeddedVisual(value: unknown): value is { ref: string; visual: InlineVisual } {
  return !!value && typeof value === 'object' && 'ref' in value && typeof value.ref === 'string' && 'visual' in value && isInlineVisual(value.visual);
}

function label(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Array.from(value).length <= limit;
}

export function isInlineVisual(value: unknown): value is InlineVisual {
  if (
    !value ||
    typeof value !== 'object' ||
    !('type' in value) ||
    !('items' in value) ||
    !('title' in value) ||
    !label(value.title, 100) ||
    ('unit' in value && value.unit !== undefined && !label(value.unit, 16))
  ) {
    return false;
  }
  const { type, items } = value;
  if (type !== 'metrics' && type !== 'bar' && type !== 'line') {
    return false;
  }
  if (!Array.isArray(items) || items.length < (type === 'line' ? 2 : 1) || items.length > (type === 'metrics' ? 6 : type === 'line' ? MAX_LINE_POINTS : 24)) {
    return false;
  }
  return items.every((item: unknown) => {
    if (!item || typeof item !== 'object' || !('label' in item) || !label(item.label, 48) || !('value' in item)) {
      return false;
    }
    const delta = 'delta' in item ? item.delta : undefined;
    const numeric = typeof item.value === 'number' && Number.isFinite(item.value);
    if (type === 'metrics') {
      return (numeric || label(item.value, 48)) && (delta === undefined || label(delta, 32));
    }
    return numeric && delta === undefined;
  });
}
