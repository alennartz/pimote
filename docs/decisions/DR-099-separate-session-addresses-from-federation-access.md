# DR-099: Separate session addresses from federation access

## Status

Accepted

## Context

A laptop can offer its sessions to a VPS without importing anything. When the VPS Manager asks the laptop Manager to administer the laptop, the latter needs to know where to send its answer. A bare session UUID on the VPS and an origin-qualified ID everywhere else made the correct address depend on who would eventually use it. Requiring a reverse import just for the reply would expose unrelated work.

## Decision

Use the persistent origin server UUID and Pi session ID together as the public Pimote session ID, even when federation is off. Keep Pi records and local profile keys native. Accept old bare IDs as local input. An ID names a session, not a route or a grant of access.

Keep a Manager at each deployment as in [DR-059](DR-059-manager-as-persona-workspace-with-persisted-sessions.md). A single elected Manager would have the wrong harness, files and environment for administering other machines. Each origin opts into sharing its Manager with a peer, subject to onward sharing. This permits direct conversations and delegation by another Manager. There is no need to reconcile persona files or memory: deployments can choose a common external memory independently of federation.

Allow paired peers to message known root sessions by default, separately from discovery and interactive access. This includes existing Manager sessions. Delivery resumes a saved conversation without changing anyone’s queue: otherwise idle reaping could silently cut off a delegated task’s reply. Archiving, not closing, ends its availability for messages. A receiver can disable messages per peer. We rejected temporary reply grants because they require tracking conversations across reconnects and relays, and don't cover a session ID handed to an agent by the user.

## Consequences

- The server ID must survive backups and moves even for a standalone installation. A cloned deployment needs a distinct ID.
- A trusted peer with an address can start or steer an agent turn, not merely reply once. Disable messaging if this is unwanted. Disabling Manager sharing alone does not silence an already known address.
- A message may have a route when a session cannot be opened, or vice versa. A dispatch acknowledgement is not a promise of a reply. The sender must not retry automatically after an ambiguous disconnect.
