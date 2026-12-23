# DR-025: Resolve Android voice requests through App Actions, not system Contacts

## Status

Accepted. Contacts sync was retired in `81070f21`; the native calling flow remains available without Contacts permissions.

## Context

DR-024 expected a custom-MIME contact row to enable Assistant resolution and a Google Contacts call button. On Pixel 8 with Android 16, Assistant did not resolve those rows, and Google Contacts did not display the button even though Android correctly resolved the declared action intent. Claiming `tel:` globally would interfere with ordinary SIM calls. Becoming the default dialer would require an exclusive role and much broader integration than Pimote needs.

The earlier one-`PhoneAccount`-per-destination design (DR-018, last revision `e5631318`) also failed in testing: Telecom capped registrations at ten per package. A PhoneAccount represents a calling service, not a callee.

## Decision

Use App Actions to resolve voice requests and Telecom for call lifecycle and audio, rather than treating contact discovery and call placement as one mechanism. The App Actions capability `actions.intent.CREATE_CALL` binds `call.participant.name` through dynamic shortcuts. The capability declaration and shortcut bindings must agree on that parameter.

Retire the old custom-MIME Contacts sync. It offered some dialer search visibility, but did not reliably expose a callable action. That was not worth keeping Contacts permissions, account management and sync machinery. The phone’s Drive picker and Android Auto's calling surface provide a way to choose destinations without system Contacts.

## Consequences

- The platform limits how many destinations can be represented by App Actions shortcuts. In-app and car search are not limited by the shortcut set.
- App Actions can start the native flow from a cold process. Fulfillment cannot assume a connected Pimote client.
- For current usage and Android Auto checks, see the [Android guide](../../mobile/android/README.md#android-auto).
