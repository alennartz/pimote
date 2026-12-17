import { defaultParkMinutes } from '@pimote/shared';
import type { RotationPark } from '@pimote/shared';

export function durationMinutes(days = '', hours = '', minutes = '') {
  if (![days, hours, minutes].every((value) => /^\d*$/.test(value))) {
    return 0;
  }
  return Number(days) * 1440 + Number(hours) * 60 + Number(minutes);
}

export function parseMinutes(text: string) {
  const value = text.trim();
  if (/^\d+$/.test(value)) {
    return Number(value);
  }
  const parts = /^(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/i.exec(value);
  return parts ? durationMinutes(parts[1], parts[2], parts[3]) : 0;
}

export function durationLabel(total: number) {
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ');
}

export function parkingShortcut(minutes = defaultParkMinutes) {
  return {
    label: `Park for ${durationLabel(minutes)}`,
    park: (): RotationPark => ({ kind: 'until', at: Date.now() + minutes * 60_000 }),
  };
}
