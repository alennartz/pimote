# Markdown in chat

Write Markdown directly in an assistant reply. Introduce the question before a block and explain what to notice or try. Prefer native blocks to a separate page when they can express the answer.

| To show information                                       | To let the reader explore or respond                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Compare values with `chart`, `metrics` or a table         | Change assumptions with `range` or `check` and see totals update                     |
| Show events on a `timeline` or locations on a `map`       | Insert an event with `splice` and compare outcomes                                   |
| Explain a flow with `mermaid` or show a patch with `diff` | Choose alternatives with `pick`, rank with `order` or sort into buckets with `group` |
| Write equations, show images or link editable files       | Collect notes with `input` and offer structured answers with `reply`                 |

Use [display blocks](#display-blocks) for a result and [interactive blocks](#interactive-blocks) for a question the reader can explore without pausing the agent. For a decision you **must wait for**, use `ask_user` when available. For a standalone report, a design mockup or interaction beyond these blocks, see [browser delivery](delivery.md).

Use the fence names below in lowercase. To show the Markdown syntax itself, wrap the example in a four-backtick fence. Invalid or oversized blocks fall back to source text. For charts, metrics, timelines, maps and diffs, keep each fence body within 128 Ki characters.

## Display blocks

### Charts and metrics

Use a standard Markdown table for side-by-side details. For a numerical comparison, trend or a few key figures, put a JSON object in a `chart` or `metrics` fence. Put metadata before `items` so complete entries can appear as the answer streams.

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

| Fence     | `type`              | Data                                                           |
| --------- | ------------------- | -------------------------------------------------------------- |
| `chart`   | `bar`               | 1–24 categories with numeric values                            |
| `chart`   | `line`              | 2–512 numeric points, equally spaced in the order supplied     |
| `metrics` | `metrics` (default) | 1–6 cards with numbers or short text and optional `delta` text |

Use one series per chart. Supply a `title` (up to 100 characters) and optionally a shared `unit` suffix (16). Each item needs a `label` (48) and a `value`. Only metrics accept text values (48) and `delta` (32). Omit unused fields rather than passing blank strings.

```metrics
{
  "title": "Release checks",
  "items": [
    { "label": "Tests", "value": 309, "delta": "+12 since Monday" },
    { "label": "Build", "value": "Passed" }
  ]
}
```

#### Use data from a file

For existing or generated data, call `pimote_render` with `embed: true` and `source` instead of transcribing rows into `items`. Use a UTF-8 CSV with a unique header row or a JSON array of objects, up to 1 MiB. Paths may be absolute or relative to the workspace. Map the exact column names or object keys:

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

### Timelines and maps

Supply 1–100 entries in display order and an optional top-level `title`. Use nonblank text.

Each event needs a `date` label and a `title`. Add a `description` for context.

```timeline
{"title":"Rollout","events":[{"date":"May","title":"Pilot","description":"Invite ten teams"},{"date":"June","title":"Launch"}]}
```

Each marker needs a `label` and numeric coordinates in decimal degrees: `lat` from −90 to 90, `lon` from −180 to 180. Selecting a location highlights its pin on the offline world map.

```map
{"markers":[{"label":"Lisbon","lat":38.72,"lon":-9.14}]}
```

### Diagrams

```mermaid
flowchart LR
  Draft --> Review --> Publish
```

Mermaid shows its source until the fence closes, then renders locally as a static image. Click or tap a diagram to open it full screen. Pinch or use the zoom controls, then drag to pan.

Omit front matter, configuration directives, external images and links. Keep diagrams under 16,000 characters and 250 edges. Unsupported diagrams remain source text.

### Patches

```diff
--- a/config
+++ b/config
@@ -1 +1 @@
-mode=preview
+mode=live
```

Use one file per unified diff and include hunk headers. Readers can switch between unified, split and source views. Displaying a diff never applies it.

### Equations

Pimote renders LaTeX math with KaTeX. For inline math, write `$f(x) = x^2$` or `\(f(x) = x^2\)`. For a display equation, put `$$` on its own line before and after the expression, or use `\[` and `\]`:

```markdown
$$
f(x) = \frac{1}{1 + e^{-x}}
$$
```

On clients with `latex` fence support, use a display fence without dollar signs:

````markdown
```latex
f(x) = \frac{1}{1 + e^{-x}}
```
````

These clients also accept `$$f(x) = x^2$$` on one line. Use the separate-line delimiters above for compatibility with older clients, or a `text` fence to show the source without rendering it.

### Images and editable files

Use `[Review the plan](file:///tmp/project%20plan.md)` to open an existing server file in Pimote’s editor. URL-encode the path. The file is read when the reader opens the link, and **Save** writes back to the original. The editor accepts UTF-8 text files up to 4 MiB. Use `pimote_send_file` for a downloadable copy or a binary file.

In assistant replies, paths like `[Source](src/main.ts)` resolve from the conversation’s working directory. Use `file:///` for absolute paths so they won’t be mistaken for web links.

For an inline image, use `![Plot](file:///tmp/plot.png)` instead. Keep the file available; no upload or hosting is needed. Images returned by `read` already appear in chat. Do not repeat them or offer a download unless asked.

## Interactive blocks

Write a small recipe in an `interactive` fence. Assign each control to a name. Later expressions recompute locally as the reader changes the controls. Omit `reply` for a local demo; include it to let the reader send results back.

### Rank priorities and collect feedback

Move the most important items to the top, remove anything out of scope and add a note. Choose **Add to reply** to review the answer before sending.

```interactive
priority = order(["Search", "Offline mode", "Export"], "Rank features")
notes = input("What did we miss?", placeholder: "Optional context", multiline: true)
reply("Priority", priority, id: "roadmap")
reply("Notes", notes)
```

### Explore a budget

Change the team size or include support to see which charges make up the monthly total.

```interactive
seats = range(1, 50, 5, "Seats")
support = check("Include support", false)
fees = [{label: "Seats", cost: seats * 12}, {label: "Support", cost: 30}]
charges = filter(fees, label == "Seats" || support)
table(charges, label, cost)
text("Monthly total: {sum(charges.cost)} USD")
```

### Choose work shared by multiple plans

Does “remove Midnight” mean unlist the theme or retire it entirely? Leave both checked to see what can start either way. Uncheck one to reveal more options.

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

### Group and estimate tasks

Add a task without an estimate and move it to Launch. Track unknowns separately.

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

### Test a counterexample

Insert a second deliberate “OK” at 3 seconds. With a 4-second window, matching by text delivers two messages, but which two?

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

### Controls

Include at least one control. Use one statement per line; calls, arrays and records can span lines. Assign each name once, before using it. Put named options after positional arguments. Recipes cannot run JavaScript, HTML, CSS or network requests.

| Control                                                 | Result and options                                                                                                                                                             |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pick(rows, "Title")`                                   | Selected rows. Default: `initial: "none", min: 0, max: 100, style: "checklist"`. Start with `initial: "all"` or an array of IDs. Use `min: 1, max: 1` for one required choice. |
| `order(rows, "Title")`                                  | Remaining rows in the reader’s order.                                                                                                                                          |
| `group(rows, ["Now", "Later"], "Title")`                | All rows with a `group` field, initially `null`. Use 1–20 distinct group names.                                                                                                |
| `check("Title", true)`                                  | Boolean toggle, initially false if the second argument is omitted.                                                                                                             |
| `input("Title", placeholder: "Notes", multiline: true)` | Text up to 2,000 characters. Starts empty; single line by default.                                                                                                             |
| `range(1, 10, 5, "Title", step: 1, unit: "s")`          | Number. Supply minimum, maximum and initial value in that order. The step defaults to 1 and must be positive.                                                                  |
| `splice(base, options, "Title")`                        | Base rows plus at most one selected option, sorted by numeric `time` in seconds. Give all rows distinct IDs.                                                                   |

For `pick`, `order` and `group`, supply up to 100 distinct strings (each becomes both ID and label) or records with unique string `id`, a `label`, optional `detail` and any data fields. Keep labels on one line, up to 200 characters. Use `style: "cards"` on a pick for alternatives with details. Readers can switch between cards and checklist without changing the selection.

String lists allow additions by default. Set `custom: false` for fixed choices such as files or commits. With `custom: true`, records can have only ID, label, detail and optionally one numeric field named by `estimate`. A blank estimate is `null`, not zero.

### Calculations and outputs

- Use strings, numbers, `true`, `false`, `null`, arrays and records. Use `+`, `-`, `*`, `/`, comparisons (`==`, `!=`, `<`, `<=`, `>`, `>=`), `&&`, `||`, `!` and parentheses.
- `rows.hours` projects a column. In `filter(rows, hours > 2)` and `map(rows, hours * rate)`, fields take precedence over variables. Use `row` for the whole record.
- `count(rows)` counts items. A `sum(rows.hours)` containing `null` is unknown. Use `coalesce(value, fallback)` to supply a default for `null`.
- `id in choices`, `containsAll(a, b)`, `overlaps(a, b)`, `intersect(a, b)`, `union(a, b)` and `except(a, b)` compare values or row IDs. `containsAll` requires a nonempty second list.
- `sort(rows, hours, "desc")` sorts by field (default ascending, nulls last). `unique(rows, key)` keeps the first row per key. A third argument allows repeats after that many seconds since the last accepted event, in `time` order.
- `text("{count(rows)} tasks")` interpolates expressions in a literal. `list(rows, "Title")` shows labels and details. `table(rows, label, hours)` shows 1–8 columns.
- `compare(expected, "Name", actual, ...)` checks up to eight alternatives against an ordered list of values. Project a column such as `rows.id` rather than comparing whole records.

Keep each fence within 32,768 characters, 64 statements, 32 visible controls and outputs combined, and 400 rendered items. Table cells count separately, and group controls count each row once per group plus once for unassigned.

### Structured replies

Use `reply("Label", value)` for each answer line. Pass a control directly to include labels, groups and estimates. The first label titles the chip. Give each fence one optional `id`: a quoted string of up to 32 ASCII letters, digits, `_`, `.`, `:` or `-`, starting with a letter or digit. Keep the combined answer within 8,192 characters.

**Reset** restores the controls. Pimote saves no click history. In a live session, **Add to reply** creates one chip above the composer, combining all the fence’s `reply` lines. The reader can inspect, edit, reorder or remove chips. Each chip is a snapshot: changing or resetting the controls leaves it alone. Adding again replaces that fence’s chip in place. Nothing reaches the agent until the reader sends or steers.

Use a short first label and give each question a distinct ID, e.g. `reply("Mobile priority", choice, id: "mobile")`. On send, Pimote escapes the attributes and body and puts each answer before the reader’s own prose:

```xml
<answer ref="mobile" source="q7v2:1" title="Mobile priority">Mobile priority: Search &amp; sync</answer>
```

Match `ref` to the question’s `id`. Pimote supplies a reference if omitted and a separate `source` to distinguish fences even when IDs repeat.
