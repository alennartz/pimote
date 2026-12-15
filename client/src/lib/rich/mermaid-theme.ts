import type { ResolvedTheme } from '@pimote/shared';

// Image-mode SVG cannot inherit the page's CSS. Recolor the saved layout without
// starting another worker or inserting untrusted markup into the document.
export function diagramImage(svg: string, theme: ResolvedTheme | null): string {
  if (theme) {
    const { ui } = theme;
    const palette = {
      bg: ui['surface-sunken'],
      fg: ui.foreground,
      muted: ui['muted-foreground'],
      line: ui['muted-foreground'],
      surface: ui['muted-surface'],
      'surface-alt': ui['surface-raised'],
      border: ui['muted-foreground'],
      accent: ui['chart-1'],
      'series-1': ui['chart-1'],
      'series-2': ui['chart-2'],
      'series-3': ui['chart-3'],
      'series-4': ui['chart-4'],
      'series-5': ui['chart-5'],
      'series-6': ui['chart-1'],
      'series-7': ui['chart-2'],
      'series-8': ui['chart-3'],
    };
    const colors = Object.entries(palette)
      .filter(([, value]) => /^[#a-zA-Z0-9.,%() /+-]+$/.test(value))
      .map(([name, value]) => `--pele-${name}:${value};`)
      .join('');
    const style = `<style>:root{${colors}--pele-font:system-ui,sans-serif;--pele-font-mono:ui-monospace,monospace}</style>`;
    svg = svg.replace(/<\/svg>$/, style + '</svg>');
  }
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.toWellFormed());
}
