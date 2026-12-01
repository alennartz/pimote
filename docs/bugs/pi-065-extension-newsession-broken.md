# Bug: `pi.*` calls target the disposed session after `ctx.newSession()`

**Status:** Fixed upstream in the Pi SDK.

In Pi 0.65.0 and 0.66.1, a captured `pi.*` action could run against the disposed session after `ctx.newSession()`. This could cause invisible side effects.

The installed SDK rejects stale session-bound calls. Use the `withSession` callback and its replacement-session context for work after a new session starts. See Pi's extension guide for the session replacement lifecycle.

`server/src/pi-065-newsession.test.ts` covers rejection of a stale `sendUserMessage` call, absence of ghost work, and prompting the replacement session.
