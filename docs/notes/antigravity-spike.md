# External harness spike: Antigravity

Source brief: **External coding harnesses**, ID `external-coding-harnesses`, in the product-manager repository's `backlog.md`. The brief proposes proving a real adapter before defining a public SDK. This spike uses Antigravity rather than Claude Code or Codex.

**Result:** Local ACP session control and session-scoped stdio MCP discovery work with Antigravity CLI 1.5.27 on Linux. A successful model response and model-initiated tool call remain unverified.

| Path                      | Evidence                                                                                                                                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PWA → ACP                 | A browser opened a listed folder from its context menu. The local `agy acp` process authenticated and returned a session ID. A submitted prompt reached the provider. Stop returned control to the browser. |
| ACP conversation          | The real CLI accepted two successive prompts with the same session ID. The provider returned HTTP 402 for depleted prepaid credits. Antigravity streamed the error as text and returned `end_turn`.         |
| Antigravity → MCP         | The real CLI started Pimote's MCP process, initialized it and listed `pimote_docs`. The MCP protocol test separately called it and read a shipped guide.                                                    |
| Permissions and lifecycle | An ACP fixture exercised explicit one-time approval, denial, startup abort, overlapping prompts and process exit. These are not observations of a model-driven edit.                                        |

[Run the experiment](../shipped/antigravity.md) with an account that has model quota. Confirm a completed `pimote_docs` tool call and a follow-up answer before extending this into a persistent session adapter.
