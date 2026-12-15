import { render } from 'pele';

export function renderDiagram(source: string): string | null {
  try {
    const { svg, width, height } = render(source, {
      links: false,
      images: false,
      responsive: false,
      maxEdges: 250,
      outputLimit: 1_000_000,
    });
    if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16_000_000)) {
      return null;
    }
    return svg;
  } catch {
    return null;
  }
}
