# DR-053: Unified workspace model — code/persona taxonomy, sparse discovery, workspace-resident persistence

## Status

Accepted

[DR-103](DR-103-share-agent-memory-not-conversation-context.md) replaces the marker, conversation and memory decisions for persistent Agents. Only code workspaces can be hubs. Teams are no longer workspaces. The legacy persona marker remains readable.

## Context

Pimote discovered and organized workspaces through three overlapping mechanisms: the repo index walk (discovery) merged with a curated project registry (DR-045), and multi-repo hubs that existed only as registry entities — invisible to the walker by design (DR-046). This worked while "a project" was the only thing worth pointing at, but the 1.0 substrate (user-defined teams of agents) needs one model that answers "what workspaces do I have and what are they?" for repositories and personas alike, reached directly or through links. Keeping the repo walk, the registry, and hub special-casing as three parallel truths would have forced every new surface (manager tree tool, persona metadata, shortcut linkage) to reconcile them. The decision unifies discovery, classification, and linkage into a single workspace model and makes the older mechanisms views over it.

> Supersedes DR-045 (Repo index orthogonal to curated projects), deleted at commit `7a525cb95e37c9a30ef5dc3e52d73a65fc13b37d`.
>
> Supersedes DR-046 (Multi-repo projects as hub folders with symlinks and a generated AGENTS.md), deleted at commit `7a525cb95e37c9a30ef5dc3e52d73a65fc13b37d`.

## Decision

**Taxonomy: two natures, decided by a marker.** Discovery checks a directory for a persona marker in `AGENTS.md` first, then for `.git` (a code workspace). With neither marker it skips the directory and searches inside. We rejected "any directory with an `AGENTS.md` is a persona" because Pimote's own repo carries project instructions in its `AGENTS.md` — the marker must be an explicit agent definition, which also reuses one existing format instead of inventing vocabulary. We rejected a third "reference" nature and the orthogonal nature × linkage attribute model because linkage describes how the tree _reaches_ a workspace, not what the workspace _is_ — a shortcut is the same workspace appearing again, not a wrapper. The strict marker is deliberate: a malformed or partial block degrades to git-fallback/skipped rather than silently minting a persona.

> **Amendment (2026-10-16):** the persona marker is front matter that carries `kind: persona`, not a `name:` key. `name` and `description` are optional strings, and the `AGENTS.md` body is the persona prompt. The code (`server/src/workspace-model/marker.ts`) and the glossary follow this rule.

The `code` and `persona` natures are independent of hub membership. The four creation kinds are `repository`, `persona`, `hub`, and `team`.

**Sparse discovery and identity by canonical path.** Discovery starts only at configured scan roots (never the manager's working directory — the manager root is not part of the tree), descends through skipped directories with no depth bound, and stops at workspaces. A skipped directory is a navigation folder only when it leads to a workspace or is a scan root.

> **Amendment (2026-10-10, DR-059):** the manager root remains excluded from the tree: it is never a scan root. When it sits inside a scan root, discovery may see its entry, but the assembled listing and tree exclude it post-detection (`RepoIndex` `excludeEntryPaths`), so no workspace row ever points at it. A workspace's top-level out-of-tree symlinks are **shortcuts** that restart discovery at their target; symlinks met during skipped descent are followed as ordinary paths. Identity is the canonical real path of a workspace, registered once per scan: the tree carries **occurrences** (reach paths) pointing at shared **entries** (identity). We rejected per-occurrence identity because a persona has one identity no matter how many ways the tree reaches it — and visit-once gives cycle safety for free. We rejected keeping a depth-bounded walk (the old repo walker) because depth bounds hide nested workspaces of interest behind an arbitrary constant. Accepted costs: completed entries reuse their first-discovery children (later occurrences inherit reach paths nobody re-derived), in-progress cycle hits emit leaf back-references (children hidden at that point), and occurrence paths record reach, not identity — followed-symlink and skipped segments survive inline by design.

**Pruning bounds descent only — shortcut names are never pruned.** Pruned names such as `node_modules`, `.git`, and `dist` stop discovery from descending through skipped directories; they never disqualify a shortcut, since top-level out-of-tree symlinks of a workspace are unconditional. A hub member may legitimately bear a prune name (`createHub` validates members as discovered workspaces), and pruning shortcut names would silently hide it. Accepted cost: a shortcut into a real build tree is traversed like any other target. Revisit if symlink farms under hubs ever make this noisy.

**Hubs are self-describing git repos.** Hub materialization adds `git init` and a `.gitignore` listing the member symlink names (symlinks and generated `AGENTS.md` unchanged from DR-046), so a hub classifies as a code workspace and its member repos surface as shortcut occurrences — the hub model falls out of the workspace model by construction. This supersedes DR-046's key consequence that "hubs are never walker-discovered repos, invisible to the repo index": that invisibility was fine when the registry was the only consumer, but under the unified model it would have made hubs permanent special cases in discovery, the repo view, and the manager tree tool. We rejected keeping registry-only hubs (that permanent special case) and rejected copying/nesting repos into the hub (duplicates state; symlinks keep members the single source of truth). Member validation stays index-members-only, so the symlink API cannot become arbitrary-link creation.

> **Amendment (2026-10-10):** "Member validation stays index-members-only" is widened: hub members are any discovered workspace-model entry (scan entries, source personas, index repos — any nature), never arbitrary filesystem paths. The guard this sentence protects is intact — the symlink API still cannot become arbitrary-link creation. Mandated by the 0.15-2 dashboard UX plan; its pre-cleanup state is available at commit `d430b58f493a21648562ea4f6f0a50f4ef869aeb`.

**Curation keys on canonical paths.** Favorite/archive/order/tags attach to the entry's canonical path (carried forward from DR-045). A moved workspace orphans its curation state — recorded, ignored on merge. We rejected move-tracking or content-derived stable IDs: they need reconciliation machinery whose cost exceeds the value of surviving a move, and canonical paths double as the natural identity key for shortcuts, conversations, and sources. The registry retained `<state>/projects` to avoid migrating existing data.

**Persona memory lives in the workspace.** A persona persists by leaving artifacts in its own workspace — today a `memory.md` linked from its `AGENTS.md` — not through conversation persistence machinery. Each conferral starts fresh; continuity lives in the workspace. This re-derives rather than inherits DR-047: the manager stays ephemeral _because_ memory is workspace-resident, with no special manager case. We rejected persistent persona/manager conversations (files, replay, resume) as heavyweight machinery for an "ask, act, done" surface. Persona memory and manager lifecycle are named future work, not part of this decision's implementation.

> **Amendment (2026-10-10, DR-059):** the carve-out for the manager. Manager conversations are ordinary persisted conversations (DR-059); the ephemerality rule now applies only to persona conferrals (P0-3). DR-059 re-decided manager lifecycle once the manager gained a real workspace: the "heavyweight machinery" cost vanished because ordinary conversation machinery exists for every workspace anyway. Workspace-resident memory is reinforced, not weakened: the manager keeps `memory.md` at its root.

**One vocabulary through the SDK boundary.** The 0.14.0→0.15.0 SDK break retired “project” without compatibility aliases. Keeping the old SDK vocabulary would have forced permanent translation at every boundary. In `@pimote/sdk/workspaces`, as in the dashboard, a workspace hosts conversations; a folder is for navigation only.

## Consequences

- The tree is now one truth: the sparse tree, the repo view (code entries + git status), and the curated list are all views over the same scan; no second recursive walker exists.
- Hubs gain a real `.git` and appear in the repo view (`list_repos`) — intentional. Guarded disband applies only to legacy worktree hubs (DR-085). Pre-existing git-less hubs remain listed as legacy rows and are never backfilled with `git init` on listing or startup.
- Occurrence reach paths are unpinned for shared children, and cycle points show leaf occurrences — consumers must treat `entry.path` as the only identity.
- Symlink mechanics remain a portability constraint (fine for the self-hosted Linux deployment).
- Bootstrapping: no directory classifies as a persona until its `AGENTS.md` gains the front-matter marker; a marker-less, git-less `AGENTS.md` includes nothing.
- Curation survives root reorganizations and discovery swaps (it hangs off identity, not reach) but not on-disk moves of the workspace itself.
- `scanWorkspaceModel` is pure and on-demand; TTL caching stays at the repo-index adapter boundary, so call-rate behavior is unchanged.
- Future revisit points if circumstances change: the canonical-path curation key (if moves turn out common) and the strict marker grammar (if real personas keep failing to parse). The DR-047 ephemerality revisit point fired and is resolved by DR-059 (manager conversations persist; persona conferrals stay ephemeral).

> **Amendment (2026-01-14; carried forward by [DR-085](DR-085-disband-closes-idle-conversations-before-removal.md)):** hub membership is the on-disk symlink inventory for every workspace with shortcut members, not a persisted creator-owned registry row. The curation document now stores overrides only. Source hub promises remain until materialization; then the inventory is authoritative. Hand-built hubs are first-class.
>
> **Amendment (DR-085):** the inventory widens to symlink members plus Git-verified nested detached worktrees; a worktree member's identity stays its canonical source checkout, and a `.pimote-hub.json` marker preserves worktree mode after the last worktree is removed. The registry still stores curation only.
>
> **Task workspaces:** the live inventory still drives discovery. A new primary hub also commits member paths in `.pimote-hub.json` so the selected hub revision determines a task’s membership. Paths resolve relative to the primary; neither links nor managed checkouts enter Git.
