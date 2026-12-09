# External harness spike: Antigravity

Source brief: **External coding harnesses**, ID `external-coding-harnesses`, in the product-manager repository's `backlog.md`. The brief proposes proving a real adapter before defining a public SDK. This spike uses Antigravity rather than Claude Code or Codex.

**Result:** Antigravity CLI 1.5.27 on Linux discovers Pimote tools over HTTP on the existing Pimote listener. Pimote registers the endpoint and its session token via ACP. A successful model response and model-initiated tool call remain unverified.

| Path                      | Evidence                                                                                                                                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PWA → ACP                 | A browser opened a listed folder from its context menu. The local `agy acp` process authenticated and returned a session ID. A submitted prompt reached the provider. Stop returned control to the browser.       |
| ACP conversation          | The real CLI accepted two successive prompts with the same session ID. The provider returned HTTP 402 for depleted prepaid credits. Antigravity streamed the error as text and returned `end_turn`.               |
| Antigravity → MCP         | The real CLI authenticated to `/mcp`, initialized MCP and received `pimote_docs` from `tools/list` (HTTP 200). The protocol test called the tool, read a guide and verified that closing the chat revoked access. |
| Permissions and lifecycle | An ACP fixture exercised explicit one-time approval, denial, startup abort, overlapping prompts and process exit. These are not observations of a model-driven edit.                                              |

Cached Google sign-in also opened a fresh ACP session without the Gemini API key. This verified authentication, not model quota.

See the [productization handoff](external-harness-handoff.md) for the next live checks, proposed SDK work, and beta release criteria.
