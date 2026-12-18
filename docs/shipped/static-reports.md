# Static report design

Choose the layout and visual style that suit the content. Use the available space on desktop and adapt to narrow mobile screens.

For mockups, put a **Desktop / Mobile** switch at the top so readers can inspect either layout on either device. Make the desktop preview fit on a phone and let readers zoom in.

For reports, matching Pimote’s theme is optional. To use it, load the bridge and reference its CSS variables with fallbacks:

```html
<script type="module" src="/pwa/theme-bridge.js"></script>
<style>
  body {
    background: var(--pimote-ui-background, white);
    color: var(--pimote-ui-foreground, #222);
  }
</style>
```

See [delivery rules](delivery.md#serving-rules) for asset and network restrictions.
