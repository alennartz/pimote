# Panels

The panels module pushes structured cards from a pi extension into the Pimote web client. A card is a small block of text in the session panel. Use cards for status, build results, or links to a hosted report. Do not use them for prose answers, and do not use them for dialogs. pi's own [extension UI APIs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) cover dialogs.

## Detect Pimote

```ts
import { detect } from '@pimote/sdk/panels';
import type { PanelHandle } from '@pimote/sdk/panels';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

const extension: ExtensionFactory = (pi) => {
  let panels: PanelHandle | null = null;
  const paint = () => panels?.updateCards([{ id: 'status', header: { title: 'Ready' } }]);

  pi.events.on('pimote:panels:sync', paint);
  pi.on('session_start', () => {
    panels = detect(pi, 'my-extension');
    paint();
  });
};

export default extension;
```

`detect(pi, key)` performs a synchronous EventBus round-trip and returns `PanelHandle` when Pimote answers, or `null` when nothing does. Call it from `session_start` or later. During initial session startup, Pimote installs its listeners after the extension factory runs. A factory-time call can therefore return `null` even in Pimote. Guard on `null` to keep the extension usable in a plain pi terminal.

`key` is a namespace for your cards. Two extensions with different keys never overwrite each other. Calling `detect()` again with the same key deactivates the previous handle, and its methods become no-ops.

Handles are scoped to one `ExtensionAPI`. Two sessions can detect the same key without affecting each other.

## Handle

```ts
interface PanelHandle {
  updateCards(cards: Card[]): void;
  clear(): void;
}
```

`updateCards` replaces the whole card set for the namespace. It is a snapshot, not a merge, so pass every card you still want.

`clear` removes the namespace.

Both methods are no-ops after the handle is deactivated.

## Card

```ts
interface Card {
  id: string;
  color?: 'accent' | 'active' | 'success' | 'warning' | 'error' | 'muted';
  header: { title: string; tag?: string };
  body?: { content: string; style: 'text' | 'code' | 'secondary' }[];
  footer?: string[];
  href?: string;
}
```

| Field          | Contract                                                                      |
| -------------- | ----------------------------------------------------------------------------- |
| `id`           | Unique within the namespace. Pimote renders it as `<namespace>:<id>`.         |
| `color`        | Semantic accent. The host chooses the exact color.                            |
| `header.title` | Card title. Always rendered.                                                  |
| `header.tag`   | Short label beside the title.                                                 |
| `body`         | Ordered sections. `text` is prose, `code` is monospace, `secondary` is muted. |
| `footer`       | Short strings along the bottom.                                               |
| `href`         | Link target. The session panel renders the whole card as a link.              |

Use `color` for state, not decoration:

| Color     | Use                               |
| --------- | --------------------------------- |
| `active`  | Work is in flight.                |
| `success` | Settled without an error.         |
| `warning` | Caution, or waiting on something. |
| `error`   | Failure.                          |
| `muted`   | Low-priority information.         |
| `accent`  | General emphasis.                 |

`href` opens in a new tab in the session panel, except a static-host route such as `/s/<slug>/`, which opens in the current tab on mobile. Pimote does not validate the value, and a cross-origin URL works as a plain anchor.

## Repaint when the client asks

Cards live in server memory for the session. A claim does not discard them, and a reconnecting client receives the current snapshot. Pimote emits `pimote:panels:sync` with `{reason: 'claim'}` when a client claims a session. It can also request a repaint after a session reset with `{reason: 'reset'}`. Emit your current cards again when you see either request:

```ts
import { detect } from '@pimote/sdk/panels';
import type { PanelHandle } from '@pimote/sdk/panels';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

const extension: ExtensionFactory = (pi) => {
  let panels: PanelHandle | null = null;
  const paint = () => panels?.updateCards([{ id: 'status', header: { title: 'Ready' } }]);

  pi.events.on('pimote:panels:sync', paint);
  pi.on('session_start', () => {
    panels = detect(pi, 'my-extension');
    paint();
  });
};

export default extension;
```

This example sends a fixed card. Build the snapshot from your extension's live state. Repainting restores the current cards if the server snapshot is empty or stale.

## Validation

Pimote validates a card set before it stores it. One invalid card rejects the entire message: the previous cards stay, and no error reaches the extension. A missing `header.title`, a bad `color`, or a non-array `body` is enough to drop the update.

Check your payload against the `Card` shape above. Pimote does not log the rejection.

## Delivery

Cards from all namespaces merge into one panel list. Namespaces keep insertion order, and each namespace keeps its own card order. Pimote coalesces pushes, so a burst of `updateCards` calls can arrive as a single repaint. Do not emit per token.

Cards are not persisted. A session that restarts runs the extension factory again, so paint from a `session_start` handler.

## Exports

`detect`, and the types `Card`, `CardColor`, `BodySection`, `BodySectionStyle`, `PanelHandle`, and `PanelMessage`.
