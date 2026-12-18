import type { Card } from '@pimote/shared';

/** Return true when `href` points to a static-host route on this Pimote origin. */
export function isStaticReportUrl(href: string, origin: string): boolean {
  try {
    const base = new URL(origin);
    const target = new URL(href, base);
    return target.origin === base.origin && /^\/s\/[^/]+(?:\/|$)/.test(target.pathname);
  } catch {
    return false;
  }
}

/** Live results carry structured content; saved turns retain the JSON text.
 * Only the hosting extension's current card can vouch for a still-active route. */
export function activeStaticReport(result: unknown, cards: ReadonlyArray<Card>, origin: string) {
  try {
    const output: unknown = typeof result === 'string' ? JSON.parse(result) : result;
    if (!output || typeof output !== 'object' || !('url' in output) || typeof output.url !== 'string') {
      return;
    }
    const url = new URL(output.url, origin);
    const slug = /^\/s\/([a-z0-9-]+)\/$/.exec(url.pathname)?.[1];
    if (!slug || url.origin !== origin || ('slug' in output && output.slug !== slug)) {
      return;
    }

    // Federation qualifies card links, not the opaque tool result.
    const card = cards.find((item) => item.id.startsWith('static-host:') && item.href?.replace(/^\/s\/~[^/]+\//, '/s/') === url.pathname);
    if (card?.href) {
      return { href: card.href, title: card.header.title.trim() || slug };
    }
  } catch {
    return;
  }
}

/** Static reports use the current tab on mobile and a new tab elsewhere. */
export function shouldNavigateStaticReportInCurrentTab(href: string, mobile: boolean, origin: string): boolean {
  return mobile && isStaticReportUrl(href, origin);
}
