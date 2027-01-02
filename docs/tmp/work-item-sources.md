# Work item sources

A print shop extension publishes job 417 once. Alice and Bob both see **Replace the cyan cartridge**. Alice parks it until 14:00. Bob sees the same park. The printer resumes at 13:30 and the source reports **Active**. At 14:00 both queues show the job as Active, not Blocked. When the operator collects the print, the source withdraws the job from both queues. Pimote never needs a printer model, conversation, checkout or harness.

**Server contract.** A work item has one key `(origin, source, id)`, one state and one shared park. Membership says whose queues contain the key. Looking up a user's queue filters the items, applies their ordering and lock preferences, and never recomputes item state for that viewer. Membership is not part of the key. The backing resource need not have the same identity or lifetime as the work item.

| State     | Meaning                            | Automatic advancement |
| --------- | ---------------------------------- | --------------------- |
| `new`     | Not started                        | Third                 |
| `active`  | In progress                        | Skip                  |
| `blocked` | Needs intervention                 | Second                |
| `done`    | Source considers the work complete | First                 |

Oldest first within each eligible group. Parking suppresses advancement regardless of state. It retains the existing manual, deadline and archive conditions. Lock remains personal. A source withdrawing an item is distinct from reporting Done.

**Extension contract.** Add `workQueue` to the process-global `PimoteExtensionContext` in `@pimote/sdk/pimote`. Export the same `WorkItemState` as core. An extension registers during factory execution and receives a publisher bound to that source and runtime.

```ts
type WorkItemState = 'new' | 'active' | 'blocked' | 'done';

interface PublishedWorkItem {
  readonly id: string;
  readonly state: WorkItemState;
  readonly since: number;
  readonly usernames: readonly string[];
  readonly title: string;
  readonly detail?: string;
  readonly url?: string;
}

interface WorkQueueExtensionContext {
  registerSource(id: string): {
    replace(items: readonly PublishedWorkItem[]): void;
  };
}
```

```ts
import type { PimoteExtension } from '@pimote/sdk/pimote';
import { watchPrintJobs } from './printers.js';

export default ((context) => {
  const source = context.workQueue.registerSource('shop.print');
  const stop = watchPrintJobs((jobs) => {
    source.replace(
      jobs.map((job) => ({
        id: job.ticket,
        state: job.needsOperator ? 'blocked' : job.finished ? 'done' : 'active',
        since: job.statusChangedAt.getTime(),
        usernames: job.operators,
        title: job.nextStep,
        detail: job.location,
        url: job.consoleUrl,
      })),
    );
  });
  context.on('shutdown', () => {
    stop();
  });
}) satisfies PimoteExtension;
```

`watchPrintJobs` belongs to the extension. It supplies the initial outstanding jobs and a complete snapshot on each change. A failed read is not an empty snapshot. The extension serializes reads, prevents older results from overwriting newer ones and withdraws access when it can no longer establish an audience. Queue reads never call extension code or wait for external I/O.

**Publication rules.**

- Source IDs are stable and unique on the origin; core IDs are reserved. Item IDs are opaque and stable for the life of the work. A new job needs a new ID, even if the printer reuses a slot. `since` is the Unix millisecond timestamp of the current state transition, not the last refresh.
- Validate and copy the entire snapshot before replacing anything. Reject duplicate item IDs, missing audiences, invalid states or timestamps, oversized payloads and unsafe links. Identical snapshots are no-ops. Reject invalid updates synchronously without partially applying them.
- Each item has an explicit set of local Pimote usernames, not display names or a wildcard. Enforce membership on reads, selection and mutations. Send each client only its own items, never the audience list. Notify both added and removed users. No peer export in the first version.
- Pimote assigns revisions, owns scheduling and persists parks by work item key, not by username or revision. A republish cannot clear a park. Check current membership and revision before applying an action; concurrent edits cannot silently overwrite one another. A shared park change refreshes all affected queues.
- Omission from a successful snapshot withdraws the item, clears its schedule and removes it from every queue. Removing only one username does not withdraw the item for the others. The source rebuilds items on startup. A restart or reload is not an empty snapshot: hide unavailable sources, preserve schedules until reconciliation, and ignore publications from retired runtimes. Stage factory publications until registration succeeds.

**Opening an item.** The existing queue selects a work item key. Built-in items can open native content. An extension item opens a standard title and plain-text detail in the main work area, with an optional user-activated HTTPS link. Automatic advancement never follows a URL. The host supplies parking and locking. No extension HTML, remote embedding, action callbacks, custom ordering or access to other sources. The user acts in the backing system; the next publication reflects the result. If a selected item disappears, remove its content and use the existing queue fallback.

**Core integration.** `server/src/work-queue/index.ts` currently asks each source for `items(user)`, while `server/src/rotation.ts` converts every result into a conversation row. Instead, index shared facts and membership separately, then project a user's queue. Native sources can update the index incrementally. `replace` is a convenience for small extension sources, not a requirement to enumerate every conversation on every change. Keep conversation-specific fields and actions on native destinations, not on the common row. Auto-advance, counts and ordering use the same work item state for every source.

- A coding assignment has one work item. A human mention can bring it into a recipient's queue and mark it for their attention without creating another item or overriding its state.
- Opening an archived transcript for reference can supply a reading item in the same queue. Its lifetime follows the open reference, not the archived assignment. Selecting it reads the transcript; closing it never unarchives the assignment. It is not a running agent. A proposed mapping is **Active** while the reference is open, excluded from automatic advancement.
- Team board mapping is independent of the SDK. A board can supply a shared item, or a source can supply narrower units of work. The SDK does not infer item identity from recipients, posts or navigation targets.

**Acceptance scenario.** Register the print source with no conversations open. Verify one publication reaches Alice and Bob but not Carol, that either operator can park it for both, and that locking it affects only that operator. Change its state while parked, reload, then let the park expire. Both users should see the latest state. Remove Bob while he is viewing the item and reject his stale actions. Withdraw the job and verify no queue entry, conversation record or schedule remains.
