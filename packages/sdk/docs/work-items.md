# Work item sources

Register a source in a [Pimote extension](authoring.md) to import work into the shared backlog. Importing an item doesn’t put it in anyone’s queue. Several people can pull the same item, and removing it from a queue doesn’t delete it.

```ts
import type { PimoteExtension } from '@pimote/sdk/pimote';

export default ((context) => {
  context.workItems.registerSource({
    id: 'support',
    async start(client) {
      await client.upsert([{ externalId: '42', title: 'Fix the invoice preview', url: 'https://support.example.com/42', priority: 3 }]);
    },
    async onEvent(event, signal) {
      if (event.kind !== 'state' || event.origin === 'source') return;
      const response = await fetch('https://support.example.com/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': event.eventId },
        body: JSON.stringify({ ticket: event.externalId, state: event.state }),
        signal,
      });
      if (!response.ok) throw new Error(`Support returned ${response.status}`);
    },
  });
}) satisfies PimoteExtension;
```

Use a stable, unique, nonblank source `id`. Pimote reserves `local`. It calls `start(client)` in the background once per successful registration, including after reload. A startup failure is logged under `[work-items]`. The source controls refreshes: keep the client for polling or webhook calls. Stop that work when `client.signal` aborts on reload or shutdown. Old clients can no longer write.

`client.upsert(items)` accepts a batch of `WorkItemImport` records. Use a nonblank `externalId` unique within the source and a nonblank `title` up to 512 characters. Optional fields are `description` (up to 32,000 characters), `url` (HTTP or HTTPS) and numeric `priority` (higher first in the backlog, default zero). Invalid input rejects the batch. Each upsert replaces the supplied items’ metadata, clearing omitted fields. Items missing from the batch stay in the backlog. The Pimote ID, state, queue membership, park, locks and linked task survive refresh and restart.

New items start in `new`. To apply an explicit change from the tracker, call `await client.requestState(externalId, state)` with `new`, `active`, `blocked` or `done`. Call `await client.requestPark(externalId, true)` to set a shared manual park or pass `false` to clear the current park. Neither call creates an item; unknown IDs reject. The client can only change its own items, never queue membership, locks or task links.

The optional `onEvent(event, signal)` receives changes for this source only. Every event has an `eventId`, `source`, `externalId`, Pimote item `id` and `origin` (`source` for client requests, otherwise `pimote`). Skip source-originated changes when writing back to the same tracker. Imports and unchanged requests don’t emit events.

| `kind`  | Value                                                                                                                                     |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `state` | `state` is the new work item state.                                                                                                       |
| `park`  | `parked` indicates whether the item is parked, including automatic releases.                                                              |
| `task`  | `taskId` is the linked task ID, or `null` when unlinked.                                                                                  |
| `queue` | `queued` is true for one pull, false for one removal. It identifies no person and doesn’t indicate whether other queues contain the item. |

Pimote saves events with the change and delivers them asynchronously in order per source, independent of other sources. Resolve the handler to acknowledge, or throw to retry with exponential backoff up to one minute. A pending handler delays later events for that source, so bound network requests. Unacknowledged events survive restarts and reloads. Deduplicate by `eventId`: the same event can arrive more than once. Delivery can begin before the initial import finishes.

`@pimote/sdk/pimote` and `@pimote/sdk` export the types `WorkItemSource`, `WorkItemImport`, `WorkItemSourceClient`, `WorkItemState` and `WorkItemEvent`.
