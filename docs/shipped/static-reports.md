# Static report design guide

Design a report for comfortable reading at 360px and at 1440px. The reader arrives with no context beyond the card title.

[Delivering output to the browser](delivery.md) covers hosting, URLs, and serving rules.

## Bundle shape

- The bundle root holds `index.html`.
- Put CSS, scripts, images, and fonts in the bundle. Use relative URLs for bundle files.
- Load scripts, styles, images, fonts, and other network resources from the Pimote origin. The policy blocks direct third-party HTTP(S) resource loads and fetches from the report document.
- Vendor external dependencies into the bundle instead of fetching them from a content delivery network or another service. The report must render offline and appear at once.
- Same-origin HTTP(S) fetches remain available. Direct WebSocket connections and external form submissions are blocked. Readers can still click ordinary links to external sites.
- Report JavaScript, the same-origin theme bridge, and `localStorage` remain available.
- Host only report bundles you trust. The policy does not isolate malicious report code or block all external communication. Report code can use WebRTC or communicate through other same-origin documents or endpoints.
- Use the system font stack. A webfont is a download the reader does not need.
- Use the [shared theme bridge](#shared-theme-bridge) for Pimote colors.

## Page structure

- A `<title>` that matches the card title.
- A viewport meta tag: `<meta name="viewport" content="width=device-width, initial-scale=1">`. Without it a phone renders a zoomed-out desktop page.
- A header block with the title, a one-line dek, and a date when the date matters.
- A key-takeaways block of 3 to 5 bullets at the top. Many readers never scroll past it.
- A table of contents with anchor links when the report has four or more sections. Keep it visible on desktop and collapse it on a phone.
- Section headings that read as complete statements, so each table-of-contents entry explains itself.

## Visual design

- Content column: `max-width` of 70 to 80 characters, centered, with generous side padding on a phone.
- Body text: 16 to 18px, line height 1.5 to 1.7, and clear paragraph spacing.
- One accent color, neutral grays for text and borders, and a light and dark palette behind `prefers-color-scheme`.
- Callout boxes for notes and warnings. A blockquote is not a callout.
- Real tables: `<th>` cells, zebra striping, and a horizontal scroll wrapper for a phone.
- Code: `<pre><code>` with a monospace stack and horizontal scroll on overflow. Add light syntax highlighting when it aids reading.
- Charts: inline SVG or a small canvas. Label every axis. A tooltip cannot carry required information, because a phone has no hover.
- For a simple chart, vendor Chart.js into the bundle. For an interactive data grid, vendor Tabulator. Neither library is served by Pimote.

## Adaptive display

Do not shrink a desktop page. Adapt the layout to the space, and check both widths before you publish.

- Use fluid layouts, relative units, and media queries instead of fixed pixel widths.
- Stack side-by-side layouts on a narrow screen, and collapse navigation that does not fit.
- Give every control a tap target of 44px or more, and keep essential information visible without hover.
- Give form controls a font size of 16px, so a phone does not zoom on focus.
- Honor `prefers-reduced-motion` when a report animates.
- Reflow tables and code blocks so they stay usable at 360px.
- On a wide screen, hold the content column at a readable width and use the remaining space for side-by-side comparison.

Check both widths in device emulation, then on a phone. Confirm there is no horizontal page scroll at either width, and no text below 14px.

## Inline charts and cards

For a single compact visual, call `pimote_static_host` directly with `inline: true`. Chat supplies the title and a full-page link. Fit the visual to the available width and height, including narrow phones. Avoid page headers and large margins.

The preview is sandboxed with scripts enabled but no same-origin access. Keep data, CSS and scripts in the HTML; use inline SVG or canvas for plots. Use a fallback palette with `prefers-color-scheme` instead of the theme bridge. Storage, module imports and fetches that work on the full page may fail in the preview.

## Shared theme bridge

Load the theme helper after the report's fallback CSS by default. Omit it only when the report's visual design is intentional and independent of the Pimote theme:

```html
<script type="module" src="/pwa/theme-bridge.js"></script>
```

The helper discovers `pimote:user` and applies the user-scoped cache. It follows cross-tab storage updates and leaves fallback styles in place when no cache exists. Loading the helper alone does not theme a report. It writes `--pimote-ui-*`, `--pimote-editor-*`, and `--pimote-terminal-*` custom properties. Report styles must consume those properties, directly or through report-local aliases:

```css
:root {
  --report-background: var(--pimote-ui-background, #f7f8fa);
  --report-foreground: var(--pimote-ui-foreground, #20242b);
  --report-accent: var(--pimote-ui-primary, #5b55d6);
}

body {
  background: var(--report-background);
  color: var(--report-foreground);
}
```

A report that uses only private variables such as `--background` or `--accent` keeps its fallback palette even when the helper loads. A report can override any resulting property after the helper runs. The helper does not rewrite report HTML or change the static-host route.
