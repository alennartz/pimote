# DR-101: Queue focus belongs to the subscription

## Status

Accepted

## Context

During a call, a completion from another project arrived while the caller was clarifying an answer. Asking the interpreter to wait for a pause still gave the model two plausible subjects for “that conversation”. Delivering each event also woke idle Managers to process updates the user might never need.

## Decision

The server follows one conversation per Manager subscription, whether started by a work queue call or by text. It delivers that conversation’s updates and takes the next conversation’s current state from the work queue instead of replaying missed events. A status check can read another conversation without switching.

Using the user’s selected conversation from [DR-088](DR-088-per-user-chip-order-and-selection.md) would navigate their browser every time Manager changed subjects. A private copy of the queue would instead let the browser and Manager disagree about pending decisions. Only focus is private. Dispatch, answers, locks, parking and removal act on the user’s existing queue.

## Consequences

An unrelated blocker can wait while the user stays on one conversation, even if it becomes the highest priority. The user can inspect the queue or switch explicitly. Ending the subscription discards focus, not work or queue changes. A call leaves an existing subscription in place.
