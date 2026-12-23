# User-facing feature map

Proof links name a manual journey, driver, or test. They do not imply that every run covers the whole feature. `none` marks a known proof gap.

| Feature                                             | Reach                                                   | Proof                                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Workspace discovery, search and paging              | Dashboard workspace list and search                     | [Journey 12](PLAN.md#12-dashboard-workspaces-hubs-and-manager), `workspace-paging-smoke`                         |
| Workspace and hub creation, membership and curation | Workspace rows and + → Create workspace                 | [Journey 12](PLAN.md#12-dashboard-workspaces-hubs-and-manager), `project-management-smoke`                       |
| Manager conversations and workspace tools           | Dashboard manager composer                              | [Journey 12](PLAN.md#12-dashboard-workspaces-hubs-and-manager), `manager-lifecycle-smoke`, `manager-tools-smoke` |
| Session creation, switching and closing             | Workspace tree, launcher and work queue                 | [Journey 1](PLAN.md#1-connect-and-open-a-session)                                                                |
| Saved, renamed, archived and deleted sessions       | Workspace session list and session actions              | [Journeys 1 and 4](PLAN.md#1-connect-and-open-a-session), `project-management-smoke`                             |
| Shared open-session profiles                        | Settings → User and work queue                          | [Journey 14](PLAN.md#14-one-user-many-devices-the-shared-open-session-set), `user-profiles-smoke`                |
| Shared live observers and reconnect                 | Open the same session from two clients                  | [Journey 4](PLAN.md#4-shared-session-observers), `session-observers-smoke`                                       |
| Prompts, responses, tools and markdown              | Session composer and transcript                         | [Journey 2](PLAN.md#2-prompt--streamed-assistant-response), `streaming-code-highlight-smoke`                     |
| Message delivery, steering and abort                | Composer delivery controls                              | [Journey 2](PLAN.md#2-prompt--streamed-assistant-response), `ux-shots/chat-delivery.mjs`                         |
| File-reference autocomplete                         | Type `@` in the composer                                | [Journey 2](PLAN.md#2-prompt--streamed-assistant-response), `at-file-syntax-smoke`                               |
| Shell commands                                      | Enter `!` or `!!` in the composer                       | [Journey 4](PLAN.md#4-shared-session-observers)                                                                  |
| Model and thinking selection, compaction and usage  | Session controls, status bar and transcript             | [Journey 2](PLAN.md#2-prompt--streamed-assistant-response), `cost-accumulation-smoke`                            |
| Provider login                                      | Enter `/login`                                          | [Journey 10](PLAN.md#10-interactive-provider-login-login), `provider-login-smoke`                                |
| Conversation tree, redo and fork                    | `/tree` and transcript actions                          | [Journey 5](PLAN.md#5-slash-commands-and-tree-navigation)                                                        |
| Session change history                              | Git branch info or saved-session action                 | [Journey 16](PLAN.md#16-review-session-changes), [review tests][change-history-review-tests]                     |
| Live subagent hierarchy and child views             | Team board → Agents or All subagents                    | [Journey 15](PLAN.md#15-inspect-and-chat-with-a-live-subagent-view), `subagents/`                                |
| Extension dialogs                                   | Extension requests during a session                     | [Journey 3](PLAN.md#3-extension-ui-bridge), `ux-shots/` dialog scene                                             |
| Extension panels and status                         | Session actions → Outputs                               | [Journey 6](PLAN.md#6-panel-cards-from-extensions)                                                               |
| Global settings and workspace instructions          | Settings and workspace actions                          | [Journey 13](PLAN.md#13-global-settings-and-workspace-instructions), `agents-md-editor-smoke`                    |
| Themes and appearance                               | Settings → User → Appearance                            | `client-themes-smoke`                                                                                            |
| File offers and downloads                           | Session toast and Downloads inbox                       | [Journey 11](PLAN.md#11-file-offer--native-download--session-inbox), `file-downloads-smoke`                      |
| Static report hosting                               | Agent static-host tools and Apps catalog                | `static-host-smoke`, `static-host-pwa-smoke`                                                                     |
| Push notifications                                  | Browser notification permission and background sessions | [Journey 7](PLAN.md#7-push-notifications)                                                                        |
| Voice calls and speech                              | Session voice-call action                               | [Journey 8](PLAN.md#8-voice-call--bind-in-call-hangup), `scripts/voice-mock-smoke.mjs`                           |
| Android calling                                     | Phone Drive, Android Auto and Assistant                 | [Journey 9](PLAN.md#9-android--phone-drive-android-auto-and-assistant-calls)                                     |
| PWA updates                                         | Update notification and reload                          | `update-notification-smoke`                                                                                      |
| PWA installation and offline launch                 | Browser install action and launcher                     | none                                                                                                             |
| External Pi process conflict                        | Open a workspace with an external Pi process            | none                                                                                                             |
| Per-message text-to-speech                          | Transcript speech action                                | none                                                                                                             |

[change-history-review-tests]: ../../client/src/lib/change-history/ChangeHistoryReview.test.ts
