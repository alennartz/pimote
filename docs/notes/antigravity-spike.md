# External harness spike: Antigravity

Source brief: **External coding harnesses**, ID `external-coding-harnesses`, in the product-manager repository's `backlog.md`. The brief proposes proving a real adapter before defining a public SDK. This spike uses Antigravity rather than Claude Code or Codex.

**Result:** Antigravity CLI 1.5.27 on Linux uses Pimote tools over HTTP on the existing Pimote listener. Pimote registers the endpoint and its session token via ACP. A later live check verified a generated reply and a model-initiated tool call with cached Google sign-in.

| Path                      | Evidence                                                                                                                                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PWA → ACP                 | A browser opened a listed folder from its context menu. The local `agy acp` process authenticated and returned a session ID. A submitted prompt reached the provider. Stop returned control to the browser.       |
| ACP conversation          | The real CLI accepted two successive prompts with the same session ID. The provider returned HTTP 402 for depleted prepaid credits. Antigravity streamed the error as text and returned `end_turn`.               |
| Antigravity → MCP         | The real CLI authenticated to `/mcp`, initialized MCP and received `pimote_docs` from `tools/list` (HTTP 200). The protocol test called the tool, read a guide and verified that closing the chat revoked access. |
| Permissions and lifecycle | An ACP fixture exercised explicit one-time approval, denial, startup abort, overlapping prompts and process exit. These are not observations of a model-driven edit.                                              |

The signed-in CLI also cancelled an active ACP prompt, accepted a follow-up, and recalled a test token after `session/load` in a fresh process. This did not verify cold reopen through Pimote.

See the [productization handoff](external-harness-handoff.md) for the next live checks, proposed SDK work, and beta release criteria.
