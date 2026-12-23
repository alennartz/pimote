# Contributing to Pimote

Use one short-lived branch and pull request per coherent change. Start from current `origin/main` and keep unrelated changes out of the PR. Describe the user-visible effect, how you tested it and any security or release implications.

## Landing a change

Maintainers and agents authorized to land a task can merge their own PRs. No reviewer approval is required. Resolve conversations, inspect the final diff and wait for all required checks. If main advances, merge `origin/main` into your branch, resolve conflicts, push and wait for fresh checks.

```sh
git push -u origin HEAD
gh pr create --base main
gh pr checks --watch --fail-fast
gh pr merge --squash --match-head-commit "$(git rev-parse HEAD)"
gh pr view <number> --json state,mergeCommit
```

Record the squash commit for task cleanup. GitHub deletes the merged branch. Never force-push main, bypass checks or change repository rules to land a PR.

## Checks

Use the Node version in `.nvmrc` and install with `npm ci`. CI builds the packages, checks types and lint, runs the test suites and SDK consumer checks, and smoke-tests an installed tarball. Dependency review blocks new high and critical vulnerabilities. CodeQL scans workflows and JavaScript/TypeScript.

Android changes also run device tooling tests, Kotlin analysis, unit tests and lint, and build unsigned phone and watch bundles. See the [Android build instructions](mobile/android/README.md) for the local toolchain. The scheduled run checks all platforms.

## Releases

A merge does not authorize a release. Only tag a confirmed version on a merged main commit. The [npm release procedure](.pi/skills/pimote-release/SKILL.md) covers publishing and retries. Published or not, `pimote-v*` and `sdk-v*` tags are permanent. Android signing and Google Play distribution are separate from PR checks.
