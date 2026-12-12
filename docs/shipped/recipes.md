# Topology recipes

Four folder kinds exist, and `pimote_create_folder` builds each one. This page gives a worked call for each kind.

Read [Folder model](folders.md) for discovery and identity, and [Hubs](hubs.md) for membership and disband.

## Select the parent

In the dashboard, **Create in** lists plain scan roots and [scanned branches](folders.md#choosing-a-creation-location).

For `pimote_create_folder`, select an existing plain scan root or a skipped directory inside one. Keep the parent outside included folders and pruned directories.

`parentPath` is checked against the scan roots only. A parent inside an included folder, or inside a pruned directory, succeeds and returns a path that discovery never shows.

Use `pimote_find_folders` to select member homes. Its rows are included folders, and a real subfolder of a row is not a candidate for either job.

## Code folder

```text
pimote_create_folder { kind: "code", name: "app", parentPath: "/srv/repos", body: "What this repo is for." }
```

Creates `app/` with a seeded `AGENTS.md` and runs `git init`. The `.git` entry is what makes discovery include the folder.

## Persona folder

```text
pimote_create_folder { kind: "persona", name: "ada", parentPath: "/srv/repos", description: "debugging specialist", prompt: "You are Ada." }
```

Creates `ada/` with a persona marker, a `memory.md` stub, and no `git init`.

```text
---
kind: persona
name: "ada"
description: "debugging specialist"
---

You are Ada.

You are a persona agent. This folder is your identity and home.
```

`description` is required. The `prompt` text precedes the shipped persona template, and the file continues with its memory-maintenance instruction. Sessions run rooted in this folder.

## Code hub

```text
pimote_create_folder { kind: "code-hub", name: "platform", parentPath: "/srv/repos", memberPaths: ["/srv/repos/api", "/srv/repos/web"] }
```

Creates `platform/` with one absolute symlink per member, a generated `AGENTS.md` with the managed member block, a `.gitignore` with one `/<member>` line each, and `git init`.

```text
/srv/repos/
├── platform/                 code hub
│   ├── AGENTS.md             generated, with the managed member block
│   ├── .gitignore
│   ├── api -> /srv/repos/api
│   └── web -> /srv/repos/web
├── api/
└── web/
```

See [Hubs](hubs.md#create-a-hub) for member requirements.

## Persona hub

```text
pimote_create_folder { kind: "persona-hub", name: "danny", parentPath: "/srv/repos", description: "crew lead", prompt: "You are Danny Ocean.", memberPaths: ["/srv/repos/rusty", "/srv/repos/livingston"] }
```

The hub itself is a persona. It carries a persona marker, the `prompt` text as its persona text, the generated member block, a `memory.md` stub, `.gitignore`, and `git init`.

```text
/srv/repos/
├── danny/                    persona (the hub)
│   ├── AGENTS.md             marker, intro, managed member block
│   ├── .gitignore
│   ├── memory.md
│   ├── rusty -> /srv/repos/rusty
│   └── livingston -> /srv/repos/livingston
├── rusty/                    persona (canonical home)
└── livingston/               persona (canonical home)
```

Unlike a plain persona folder, a persona hub adds no shipped persona template. The prompt stands alone. The remaining structure matches a code hub.

Sessions can run in the hub or in its member folders.

## Worktree hub

Add `memberRepresentation: "worktree"` to either hub kind to hold code members as nested detached checkouts:

```text
pimote_create_folder { kind: "code-hub", name: "platform", parentPath: "/srv/repos", memberPaths: ["/srv/repos/api", "/srv/repos/web"], memberRepresentation: "worktree" }
```

```text
/srv/repos/
├── platform/                        code hub, worktree mode
│   ├── AGENTS.md
│   ├── .gitignore                   marker line plus one /<member> line each
│   ├── .pimote-hub.json             {"memberRepresentation":"worktree"}
│   ├── api/                         detached worktree of /srv/repos/api
│   └── web/                         detached worktree of /srv/repos/web
├── api/
└── web/
```

For membership and branch safeguards, see [Hubs](hubs.md#change-membership).

`pimote_disband_hub` deletes the hub directory, including its Git repository. Back up hub-level history and read the [disband safeguards](hubs.md#disband-a-worktree-hub) first.
