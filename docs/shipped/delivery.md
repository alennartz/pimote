# Delivering output to the browser

Two tools put files in front of the reader: `pimote_static_host` serves an HTML bundle as a page, and `pimote_send_file` offers a one-shot download. Both belong to extensions that load in every session.

`static-reports.md` covers how to design reports and mockups.

## Link a file in chat

Use `[Review the plan](file:///tmp/project%20plan.md)` to open an existing server file in Pimote’s editor. URL-encode the path. The file is read when the reader opens the link, and **Save** writes back to the original. The editor accepts UTF-8 text files up to 4 MiB. Use `pimote_send_file` for a downloadable copy or a binary file.

In assistant replies, paths like `[Source](src/main.ts)` resolve from the conversation’s working directory. Use `file:///` for absolute paths so they won’t be mistaken for web links.

For an inline image, use `![Plot](file:///tmp/plot.png)` instead.

## Show a chart or metric cards in chat

Write a fenced block directly between paragraphs in an assistant answer. Charts and cards grow as complete entries arrive. Put the title, type and column names before the data so readers can see the first entries immediately. Diffs stream as code until the first patch lines are available. Mermaid shows its source until the fence closes. Introduce the question before the block and explain the takeaway after it. To show the syntax literally, wrap the example in a four-backtick Markdown fence.

For data visualizations, prefer inline charts and metric cards over standalone reports. Pimote draws them from data in the transcript without files, HTML, or panel entries.

````markdown
The build finished sooner after we enabled caching.

```chart
{
  "type": "bar",
  "title": "Build time",
  "unit": "s",
  "items": [
    { "label": "Before", "value": 42 },
    { "label": "After", "value": 27 }
  ]
}
```

Most of the savings came from dependency installation.
````

Use `bar` for up to 24 categories or `line` for 2–512 equally spaced points in display order. Both take a single numeric series. Use `metrics` for 1–6 cards with numeric or short text values and optional `delta` text. For example:

```metrics
{
  "title": "Release checks",
  "items": [
    { "label": "Tests", "value": 309, "delta": "+12 since Monday" },
    { "label": "Build", "value": "Passed" }
  ]
}
```

### Load data from a file

For existing or generated data, call `pimote_render` with `embed: true` and `source` instead of `items`. Use a UTF-8 CSV with a unique header row or a JSON array of objects, up to 1 MiB. Paths may be absolute or relative to the workspace. Map the exact column names or object keys:

```json
{
  "embed": true,
  "type": "line",
  "title": "API latency",
  "unit": "ms",
  "source": { "path": "benchmarks.csv", "label": "timestamp", "value": "p95" }
}
```

Paste the returned JSON (for example, `{"ref":"abcdef123456"}`) unchanged inside a `chart` fence in the same conversation. A reference needs its tool result; it does not travel with copied Markdown. Omit `embed` to display the result at the tool call instead.

For metrics, `source.delta` can name a change column. Pimote snapshots just the mapped values in file order. Editing or deleting the source does not change the chart. The same item limits apply; filter or aggregate larger datasets before rendering.

## Write equations in chat

Pimote renders LaTeX math with KaTeX. For inline math, write `$f(x) = x^2$` or `\(f(x) = x^2\)`. For a display equation, put the expression in a `latex` fence without dollar signs:

````markdown
```latex
f(x) = \frac{1}{1 + e^{-x}}
```
````

Display math also accepts `$$f(x) = x^2$$` or separate lines for the opening and closing delimiters (`$$` and `$$`, or `\[` and `\]`). Use a `text` fence to show the source without rendering it.

## Other assistant Markdown blocks

Use a named fence with the following body. Timeline and map accept an optional `title` and up to 100 entries. Keep each block under 128 Ki characters. Invalid data stays readable as source.

```timeline
{"events":[{"date":"May","title":"Launch","description":"Opened registration"}]}
```

```map
{"markers":[{"label":"Lisbon","lat":38.72,"lon":-9.14}]}
```

Use decimal degrees. Selecting a location highlights its pin on the offline world map.

```mermaid
flowchart LR
  Draft --> Review --> Publish
```

Mermaid diagrams render locally as static images. Click or tap a diagram to open it full screen. Pinch or use the zoom controls, then drag to pan.

Omit front matter, configuration directives, external images and links. Keep diagrams under 16,000 characters and 250 edges. Unsupported diagrams remain source text.

```diff
--- a/config
+++ b/config
@@ -1 +1 @@
-mode=preview
+mode=live
```

Use one file per unified diff and include hunk headers. Readers can switch between unified, split and source views. Displaying a diff never applies it.

### Interactive choices and what-ifs

Introduce the question in prose, then use an `interactive` fence in your reply to let the reader explore consequences. It doesn't pause the agent. For a blocking decision, use `ask_user` if available.

**Reset** restores the controls. Pimote saves no click history. Omit `reply` for a local demo, or include it to offer **Add to reply** in a live session. Each fence contributes one chip above the composer, combining all its `reply` lines. The reader can inspect, edit, reorder or remove chips. Each chip is a snapshot: changing or resetting the controls leaves it alone. Adding again replaces that fence’s chip in place. Nothing reaches the agent until the reader sends or steers.

Use a short first label and give each question a distinct ID, e.g. `reply("Mobile priority", choice, id: "mobile")`. On send, Pimote escapes the attributes and body and puts each answer before the reader’s own prose:

```xml
<answer ref="mobile" source="q7v2:1" title="Mobile priority">Mobile priority: Search &amp; sync</answer>
```

Match `ref` to the question’s `id`. Pimote supplies a reference if omitted and a separate `source` to distinguish fences even when IDs repeat.

**Find shared work.** Does “remove Midnight” mean unlist the theme or retire it entirely? Leave both checked to see what can start either way. Uncheck one to reveal more options.

```interactive
plans = pick(["Unlist", "Retire"], "Possible meanings", initial: "all", min: 1, style: "cards", custom: false)
work = [
  {id: "hide", label: "Hide Midnight in the picker", applies: ["Unlist", "Retire"]},
  {id: "keep", label: "Test that saved Midnight profiles still load", applies: ["Unlist"]},
  {id: "move", label: "Migrate Midnight profiles to System", applies: ["Retire"]}
]
shared = filter(work, containsAll(applies, plans.id))
start = pick(shared, "Start now", initial: "all")
hold = except(filter(work, overlaps(applies, plans.id)), start)
list(hold, "On hold")
reply("Possible meanings", plans, id: "midnight")
reply("Start now", start)
reply("On hold", hold)
```

**Estimate the launch.** Add a task without an estimate and move it to Launch. Track unknowns separately.

```interactive
tasks = group([
  {id: "tour", label: "Product tour", hours: 3},
  {id: "faq", label: "FAQ", hours: 1}
], ["Launch", "Later"], "Documentation", custom: true, estimate: "hours")
launch = filter(tasks, group == "Launch")
known = filter(launch, hours != null)
text("Launch hours: {sum(known.hours)} known · Tasks without estimates: {count(launch) - count(known)}")
reply("Documentation", tasks)
```

**Test a counterexample.** Insert a second deliberate “OK” at 3 seconds. With a 4-second window, matching by text delivers two messages, but which two?

```interactive
base = [
  {id: "first", label: "Send OK (A)", time: 0, body: "OK", key: "A"},
  {id: "retry", label: "Retry A", time: 4, body: "OK", key: "A"}
]
trace = splice(base, [{id: "second", label: "Send OK again (B)", time: 3, body: "OK", key: "B"}], "Insert a send")
window = range(1, 10, 4, "Deduplication window", unit: "s")
expected = filter(trace, id != "retry")
compare(expected.key, "By text", unique(trace, body, window).key, "By send ID", unique(trace, key).key)
```

**Recipe reference.** Include at least one control. Assign each name once; later lines recompute as controls change. One statement per line (calls and arrays can span lines), up to 64 statements and 32 Ki characters. No JavaScript, HTML, CSS or network requests.

- `pick(rows, "Title")` returns selected rows. Options: `initial` (`"none"`, `"all"` or IDs), `min: 0`, `max: 100` (1 for single choice), `style` (`"checklist"` or `"cards"`). Use a checklist for a compact list or cards for distinct alternatives with optional `detail` text. Select the style name beside a question to switch layouts without changing the answer.
- `order(rows, "Title")` returns remaining rows in the reader's order. `group(rows, ["Now", "Later"], "Title")` adds a `group` field (`null` until assigned).
- All three take up to 100 distinct strings (both `id` and `label`) or records with unique string `id`, `label`, optional `detail` and data fields. String lists allow additions by default. Set `custom: false` for fixed choices like files or commits. Use `custom: true` only for labels, optionally with one numeric field named by `estimate`. A blank estimate is `null`, not zero.
- Other inputs: `check("Title", true)`, `input("Title", placeholder: "Notes", multiline: true)`, `range(1, 10, 5, "Title", step: 1, unit: "s")`. `splice(base, options, "Title")` inserts at most one option in `time` order (seconds).
- `rows.hours` projects a column. In `filter(rows, condition)` and `map(rows, expression)`, row fields take precedence over variables. Use arithmetic, comparisons, `&&`, `||`, `!`, `count`, `sum` and `coalesce(value, fallback)`. A sum containing `null` is unknown.
- `in`, `containsAll`, `overlaps`, `intersect`, `union` and `except` compare values or row IDs. `sort(rows, hours, "desc")` sorts by field. `unique(rows, key)` keeps the first of each key; a third argument allows repeats after that many seconds since the last accepted event.
- Outputs: `text("{count(rows)} tasks")`, `list(rows, "Title")`, `table(rows, label, hours)`, `compare(expected, "Name", actual, ...)` for ordered lists of values. `reply("Label", value)` adds a summary line. Pass the control directly to include labels, groups and estimates. The first label titles the chip. Use one optional `id` per fence: a quoted string of up to 32 ASCII letters, digits, `_`, `.`, `:` or `-`, starting with a letter or digit.

## Explore designs with mockups

For UI/UX brainstorming, visual design exploration, or layout proposals, use `pimote_static_host` to show high-fidelity mockups without waiting for a report request. Prefer showing alternatives side by side or with a switch over describing them in prose or ASCII diagrams.

## Host a report

Use `pimote_static_host` when the reader asks for a standalone report or the content needs a custom layout or interaction that inline visuals cannot provide.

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

- It adds a card to the session panel, with the title, optional tag, optional color, and the report as its link.
- A report opens automatically only if you're viewing that session in a visible, focused Pimote window and have interacted with it in the last five minutes. It opens in a new tab on desktop (unless blocked) and in the current tab on mobile. If you were away, it won't open when you return. Use the panel card to open it.
- It persists the registration for the session.

The card keeps the metadata from registration. A later title change reaches only the next registration.

### Already hosted

Hosting a directory that is already hosted returns the existing entry:

```json
{ "slug": "build-report", "url": "/s/<slug>/", "alreadyHosted": true, "message": "…" }
```

This reuse crosses sessions. A second session that hosts another session's bundle receives that session's slug, with no new card and no navigation, and it cannot remove that registration. Reuse the URL. Edit the source files instead of registering again.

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

A registration lives as long as its session record exists.

- The report serves while its session is open.
- A closed session drops the routes until it loads again. The registration survives.
- No expiry applies. Server boot removes registrations whose session record is gone.

Remove a registration when its card no longer belongs in the session:

```text
pimote_static_host_remove { slug: "build-report" }
```

The result is `{removed}`. `false` means the slug is unknown, already removed, or owned by another session. The source files stay.

## Offer a file

```text
pimote_send_file { path: "reports/summary.csv" }
```

The path resolves from the session working directory. An absolute path needs no containment in it, because any file the server can read is offerable. The target must be a regular file.

Pimote stores offer metadata, not a server-side copy of the file. Offering, downloading, or cancelling does not delete the source file.

The result is `{id, filename, sizeBytes}`. There is no URL in the result. The browser renders the offer as a link to `/d/<id>` and shows a toast while that session is on screen.

| Property | Behavior                                                                       |
| -------- | ------------------------------------------------------------------------------ |
| Filename | The basename at offer time. A later rename does not change it.                 |
| Size     | The size at offer time.                                                        |
| Bytes    | Read from the source file when the reader clicks.                              |
| Reuse    | A click consumes the offer. One offer, one download.                           |
| Expiry   | None. An offer survives a restart and stays claimable while its session loads. |
| Cleanup  | `pimote_cancel_file_send { id }` revokes it.                                   |

`pimote_cancel_file_send` returns `{cancelled}`, and `false` for an unknown, consumed, or revoked offer, or one owned by another session.

A click that finds the source missing consumes the offer and answers `404`. Offer the file again after a failed click.

## Choose between them

| Intent                         | Tool                                 |
| ------------------------------ | ------------------------------------ |
| A text file to edit in place   | Markdown link to a `file:///` URL    |
| A report to read or to share   | `pimote_static_host`                 |
| UI/UX or layout alternatives   | `pimote_static_host`                 |
| A chart or key figures in chat | `chart` or `metrics` Markdown fence  |
| A what-if comparison in chat   | `interactive` Markdown fence         |
| A custom interactive page      | `pimote_static_host`                 |
| An artifact to save or upload  | `pimote_send_file`                   |
| A short prose answer           | Neither. Answer in the conversation. |
