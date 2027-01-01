# Delivering output to the browser

Two tools put files in front of the reader: `pimote_static_host` serves an HTML bundle as a page, and `pimote_send_file` offers a one-shot download. Pi loads them as extensions; external coding harnesses receive them through MCP.

For inline visuals, interactive choices and editable file links, see [Markdown in chat](markdown.md). For report and mockup design, see [Static report design](static-reports.md).

## Explore designs with mockups

For UI or layout exploration, make a quick mockup and publish it with `pimote_static_host` without asking for permission. Show alternatives side by side or with a switch.

## Host a report

When the user explicitly asks for a report, create it and publish it with `pimote_static_host`. Choose the style that fits the report; matching Pimote is optional. Otherwise, keep analysis, visualizations and interactive questions in [chat](markdown.md).

```text
pimote_static_host { slug: "build-report", folder: "/srv/work/report", title: "Build report", tag: "weekly", color: "success" }
```

The bundle root must hold `index.html`. `folder` must be an absolute path to an existing directory.

`color` accepts `accent`, `active`, `success`, `warning`, `error`, or `muted`. Pimote does not validate `title` or `tag`, and an empty title leaves a blank card.

The result is `{slug, url, alreadyHosted?, message?}`. The URL is origin-relative:

```text
/s/<slug>/
```

A slug uses lowercase letters, digits, and single hyphens, with 1 to 64 characters. A different bundle that asks for a taken slug gets `-2`, `-3`, and so on.

A registration does three things:

- It adds a link under **Conversation actions** (…) → **Outputs**. While the report is available, select the report card in the transcript to open it or the chevron to inspect the tool details.
- A report opens automatically only if you're viewing that conversation in a visible, focused Pimote window and have interacted with it in the last five minutes. It opens in a new tab on desktop (unless blocked) and in the current tab on mobile. If you were away, it won't open when you return. Open it from the transcript or **Outputs**.
- It persists the registration for the conversation.

The card keeps the metadata from registration. A later title change reaches only the next registration.

### Already hosted

Hosting a directory that is already hosted returns the existing entry:

```json
{ "slug": "build-report", "url": "/s/<slug>/", "alreadyHosted": true, "message": "…" }
```

Reuse works across conversations. If another conversation already hosts this bundle, the tool returns its slug without creating a card or opening the page. Only the original conversation can remove the registration. Reuse the URL and edit the source files instead of registering again.

### Live source

Pimote streams each file from disk on request, so an edit shows on the next reload without another call. Keep the bundle in place while its URL must work.

### Serving rules

| Request                                                | Response                            |
| ------------------------------------------------------ | ----------------------------------- |
| `/s/<slug>/`                                           | `index.html`.                       |
| `/s/<slug>/path/dir/`                                  | `index.html` inside that directory. |
| `/s/<slug>`                                            | `301` to `/s/<slug>/`.              |
| Unknown slug, missing file                             | `404`.                              |
| `..`, a backslash, or a symlink that leaves the bundle | `404`.                              |

There is no fallback to `index.html` inside a bundle. Link with relative URLs, because a leading `/` resolves against the Pimote origin and not the bundle.

Content type comes from a fixed table: HTML, JS, CSS, JSON, text, Markdown, SVG, PNG, JPEG, GIF, WebP, ICO, WOFF, WOFF2, TTF, and `.map`. Every other extension is served as `application/octet-stream`.

Responses carry `Cache-Control: no-cache, no-store, must-revalidate` and `X-Content-Type-Options: nosniff`. Reports load scripts, styles, images, fonts, and other network resources from the Pimote origin. The report's content security policy blocks direct third-party HTTP(S) resource loads and fetches from the report document. Same-origin HTTP(S) fetches remain available. Direct WebSocket connections and external form submissions are blocked. Readers can still click ordinary links to external sites. Vendor external dependencies into the bundle instead of fetching them from third-party services.

Report JavaScript, the same-origin theme bridge, and `localStorage` remain available. Reports share Pimote's origin and can access same-origin HTTP endpoints and browser storage. The policy does not isolate malicious report code or block all external communication. Report code can use WebRTC or communicate through other same-origin documents or endpoints. Host only report bundles you trust.

Pimote sends a script-blocking policy with SVG and other XML-based image documents that it serves. Inline SVG in HTML follows the containing document's policy. Previously cached immutable images can retain older headers until they expire or the browser cache is cleared.

### Lifetime

A registration lives as long as its conversation record exists.

- The report serves while its conversation is open.
- A closed conversation drops the routes until it loads again. The registration survives.
- No expiry applies. Server boot removes registrations whose conversation record is gone.

Remove a registration when its card no longer belongs in the conversation:

```text
pimote_static_host_remove { slug: "build-report" }
```

The result is `{removed}`. `false` means the slug is unknown, already removed, or owned by another conversation. The source files stay.

## Offer a file

```text
pimote_send_file { path: "reports/summary.csv" }
```

The path resolves from the conversation’s working directory. An absolute path needs no containment in it, because any file the server can read is offerable. The target must be a regular file.

Pimote stores offer metadata, not a server-side copy of the file. Offering, downloading, or cancelling does not delete the source file.

The result is `{id, filename, sizeBytes}`. There is no URL in the result. The browser renders the offer as a link to `/d/<id>` and shows a toast while that conversation is on screen.

| Property | Behavior                                                                            |
| -------- | ----------------------------------------------------------------------------------- |
| Filename | The basename at offer time. A later rename does not change it.                      |
| Size     | The size at offer time.                                                             |
| Bytes    | Read from the source file when the reader clicks.                                   |
| Reuse    | A click consumes the offer. One offer, one download.                                |
| Expiry   | None. An offer survives a restart and stays claimable while its conversation loads. |
| Cleanup  | `pimote_cancel_file_send { id }` revokes it.                                        |

`pimote_cancel_file_send` returns `{cancelled}`, and `false` for an unknown, consumed, or revoked offer, or one owned by another conversation.

A click that finds the source missing consumes the offer and answers `404`. Offer the file again after a failed click.
