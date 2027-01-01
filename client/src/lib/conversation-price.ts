import type { CostBands } from '@pimote/shared';
import { defaultCostBands } from '@pimote/shared';
import { formatCostUsd } from '#lib/cost-disclosure.js';

const colors = {
  low: 'var(--status-connected)',
  typical: 'var(--foreground)',
  elevated: 'var(--primary)',
  high: 'var(--warning)',
  'very-high': 'var(--destructive)',
};

export function conversationPrice(cost: number | null | undefined, thresholds: CostBands = defaultCostBands) {
  if (cost === null || cost === undefined) {
    return null;
  }
  const label = formatCostUsd(cost);
  if (!label) {
    return null;
  }
  const [typical, elevated, high, veryHigh] = thresholds;
  const band = cost < typical ? 'low' : cost < elevated ? 'typical' : cost < high ? 'elevated' : cost < veryHigh ? 'high' : 'very-high';
  return { label, band, color: colors[band] };
}
