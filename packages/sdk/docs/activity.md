# Activity

The activity module lets an extension veto Pimote's idle reaper. Register a responder if your extension owns work the root conversation cannot see, such as background subagents that keep running after the root turn settles.

## When Pimote closes a conversation

Pimote closes conversations that hold no work. It checks every 60 seconds and closes a conversation whose idle time exceeds `idleTimeout`, which defaults to 30 minutes.

A conversation is busy, and stays open, while any of these holds:

- A browser observes it.
- A voice call is active.
- A bash command runs, or a bash dispatch is in flight.
- Tree navigation is in progress.
- A turn has not settled.
- An extension reports activity through this module.

Before reaping an idle conversation, Pimote polls its extensions and reads their answers synchronously. A conversation whose extensions answer `true` stays open, and the next check re-asks.

Disbanding a hub, isolating a task member and archiving a task workspace also poll otherwise idle, unobserved conversations before closing them. An active response blocks the operation. Ordinary conversation archives also respect active responses. A user who explicitly chooses **Abort and archive** stops the conversation without waiting for an idle response.

## Register a responder

```ts
import { answerActivity } from '@pimote/sdk/activity';

answerActivity(pi, () => myAgents.some((agent) => agent.state === 'running'));
```

`answerActivity(pi, isActive)` registers one responder on the Pi session’s EventBus and returns a function that removes it. The bus dies with the session, so the unsubscribe exists mainly for tests.

The callback must be synchronous. The round-trip is an inline emit, so an answer that arrives later is indistinguishable from no answer.

The callback runs at poll time, not at registration time. Read live state through a stable owner object instead of capturing a value.

A callback that throws answers `active: true`, so a broken predicate parks the conversation instead of destroying work. Pimote logs the throw.

## Several responders

Extensions answer independently, and Pimote ORs the answers. One assertion of live work holds the conversation open.

With no responder, the base rule applies and an idle conversation is reaped.

## What counts as live work

That is your policy. Pimote learns only a boolean, and it never inspects what the work is. Answer `true` when closing the conversation now would lose work, and `false` when it would not.

## Server side

`askActivity(bus)` is the Pimote-side twin of the poll. It emits `pimote:activity:request`, reads every answer inline, and returns `true` when any responder claims work. It fails open: no responder means no background work.

Extensions do not call it. It ships in the SDK so the whole protocol lives in one module and tests can drive both ends.

## Exports

`answerActivity`, `askActivity`, and the type `ActivityMessage`.
