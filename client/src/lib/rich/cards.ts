import { mount } from 'svelte';
import { liveView, parseObject } from './live-view.svelte.js';
import type { Component } from 'svelte';
import Comparison from './Comparison.svelte';
import GeographicMap from './GeographicMap.svelte';
import Timeline from './Timeline.svelte';

type Card = { title?: string };
export type TimelineData = Card & { events: Array<{ date: string; title: string; description?: string }> };
export type ComparisonData = Card & { columns: Array<string>; rows: Array<{ label: string; values: Array<string | number | boolean> }> };
export type MapData = Card & { markers: Array<{ label: string; lat: number; lon: number }> };

function record(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function items(value: unknown): value is Array<unknown> {
  return Array.isArray(value) && value.length > 0 && value.length <= 100;
}

function isCard(value: unknown): value is Card {
  return record(value) && (!('title' in value) || text(value.title));
}

function card<T extends Card>(view: Component<{ data: T }>, valid: (value: Card) => value is T) {
  return liveView<T>(
    (source) => {
      const data = parseObject(source);
      return isCard(data) && valid(data) ? data : undefined;
    },
    (target, read) =>
      mount(view, {
        target,
        props: {
          get data() {
            return read();
          },
        },
      }),
  );
}

export const mountTimeline = card(
  Timeline,
  (data): data is TimelineData =>
    'events' in data &&
    items(data.events) &&
    data.events.every(
      (event) => record(event) && 'date' in event && text(event.date) && 'title' in event && text(event.title) && (!('description' in event) || text(event.description)),
    ),
);

export const mountComparison = card(Comparison, (data): data is ComparisonData => {
  if (!('columns' in data && 'rows' in data)) {
    return false;
  }
  const { columns, rows } = data;
  return (
    items(columns) &&
    columns.length >= 2 &&
    columns.length <= 8 &&
    columns.every(text) &&
    items(rows) &&
    rows.every(
      (row) =>
        record(row) &&
        'label' in row &&
        text(row.label) &&
        'values' in row &&
        items(row.values) &&
        row.values.length === columns.length &&
        row.values.every((value) => text(value) || typeof value === 'boolean' || Number.isFinite(value)),
    )
  );
});

export const mountMap = card(
  GeographicMap,
  (data): data is MapData =>
    'markers' in data &&
    items(data.markers) &&
    data.markers.every(
      (marker) =>
        record(marker) &&
        'label' in marker &&
        text(marker.label) &&
        'lat' in marker &&
        typeof marker.lat === 'number' &&
        Math.abs(marker.lat) <= 90 &&
        'lon' in marker &&
        typeof marker.lon === 'number' &&
        Math.abs(marker.lon) <= 180,
    ),
);
