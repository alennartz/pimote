---
name: pimote-release
description: Release the portable Pimote app and @pimote/pimote together or @pimote/sdk independently. Use for version bumps, release tags, signing setup, or checking and recovering GitHub Actions publish runs.
---

# Pimote Release

This skill is specific to the `pimote` repository.

Use it when the user wants to:

- decide the next release version
- publish `@pimote/pimote`
- publish `@pimote/sdk`
- recover from a failed publish
- verify a GitHub Actions publish run

## Release targets

There are two independently published npm packages in this repo:

1. **App**: `@pimote/pimote` and the Linux, macOS and Windows portable archives. Read [Releasing Pimote](../../../docs/releasing.md) before tagging for signing setup and build-only rehearsal.
2. **SDK package**: `@pimote/sdk` at `packages/sdk/`

Always confirm which package is being released before making changes.

## Version source of truth

The root `package.json` is the source of truth for the app, server, client, and SDK versions. Its `version` lifecycle script copies the root version to the three workspace manifests and pins the root's existing `@pimote/sdk` dependency to that version. It then runs `npm install --package-lock-only` to refresh `package-lock.json`.

If the SDK dependency is absent, stop and restore it before releasing. For version or lockfile drift, run `npm version <current-version> --allow-same-version --no-git-tag-version` from the repo root. Review and commit the synchronized files before tagging.

If the selected release commit already has the requested version, skip the bump. Validate synchronization even when no bump is needed. Otherwise, do **not** hand-edit package manifest versions. Run the bump from the repo root, regardless of the release target:

```bash
npm version patch --no-git-tag-version
npm version minor --no-git-tag-version
npm version major --no-git-tag-version
npm version 0.1.2 --no-git-tag-version
```

## Ask before choosing the bump

Do **not** guess the next version number.

When the user has not specified the exact version, discuss the bump first:

- patch = fixes / packaging / small polish
- minor = new user-facing capabilities
- major = intentional breaking changes

If helpful, summarize recent commits since the last relevant tag before recommending patch/minor/major.

## Validation before tagging

Validate the source on the release commit. For a bump, validate the files that will form the version commit.

For both release targets, install from the lockfile even when no bump was needed:

```bash
npm ci
```

If installation or version validation fails because of version or lockfile drift, repair it as described above and repeat the checks.

For **app releases**, verify version synchronization and the installed SDK workspace link. If the installed SDK does not resolve to the workspace, stop and investigate.

```bash
npm run test:versions && node --input-type=module -e "import { realpathSync } from 'node:fs'; if (realpathSync('node_modules/@pimote/sdk') !== realpathSync('packages/sdk')) throw new Error('Installed SDK does not resolve to the SDK workspace');"
```

If both checks pass, run:

```bash
npm run build && make test && node --test scripts/release.test.mjs && npm pack --dry-run
```

Optionally smoke-test the packed app install:

```bash
TARBALL=$(node -e "const { execFileSync } = require('node:child_process'); const out = execFileSync('npm', ['pack', '--ignore-scripts', '--json'], { encoding: 'utf8' }); const info = JSON.parse(out); console.log(info[0].filename);")
TMPDIR=$(mktemp -d)
cd "$TMPDIR"
npm init -y >/dev/null
npm install "/absolute/path/to/$TARBALL"
npx pimote help
```

For **sdk releases** run:

```bash
npm run test:versions && npm run build --workspace=@pimote/sdk && npm run test --workspace=@pimote/sdk -- --run
```

## Land the release

Commit any version changes on a task branch and follow the [GitHub workflow](../../../AGENTS.md#github-workflow). A version bump requires a PR just like any other change. Merge only when authorized. Wait for the PR to land before tagging.

Fetch `origin/main` and identify the **squash commit** on it, not the PR head. Verify the selected commit is on main and contains the requested version in both the root and SDK manifests. If the tree changed since validation, validate the merged tree again.

```bash
git fetch origin main --tags
git merge-base --is-ancestor <release-commit> origin/main
git show <release-commit>:package.json
git show <release-commit>:packages/sdk/package.json
```

## Tag patterns

The tag must match the package version on that exact commit. Replace `<release-commit>` with the selected commit's SHA.

### App tags

```bash
git tag pimote-vX.Y.Z <release-commit>
git push origin pimote-vX.Y.Z
```

This triggers:

- `.github/workflows/publish-pimote.yml`

#### The app tag suffix is user-visible

The running server shows an update banner whose **View release** button links to
`https://github.com/alennartz/pimote/releases/tag/pimote-v<published-version>` (template in
`server/src/update-check.ts`). So the tag suffix must be **exactly** the published version — no
`-retry`, `-hotfix`, or other decoration.

The release workflow checks the tag against the manifest version and requires the commit to be on `main`. Release tags are immutable. Check for an existing tag before creating one and follow the recovery procedure below if it already exists.

The portable updater also uses this exact
tag to locate the signed GitHub Release. Check the native builds and npm upgrade smoke tests before
approving the `release` environment. The workflow publishes the downloadable release first and
verifies its assets again before promoting the npm tarball.

### SDK tags

```bash
git tag sdk-vX.Y.Z <release-commit>
git push origin sdk-vX.Y.Z
```

This triggers:

- `.github/workflows/publish-sdk.yml`

## Checking the publish run

Use the GitHub CLI for the release target.

For the app:

```bash
gh run list --workflow "Publish @pimote/pimote" --limit 5
```

For the SDK:

```bash
gh run list --workflow "Publish @pimote/sdk" --limit 5
```

Watch a run:

```bash
gh run watch <run-id> --exit-status
```

Inspect failures:

```bash
gh run view <run-id> --log-failed
```

The publish workflows use the `next` dist-tag for prereleases. Verify the exact published version of the release target.

For the app:

```bash
npm view @pimote/pimote@X.Y.Z version
```

For the SDK:

```bash
npm view @pimote/sdk@X.Y.Z version
```

For the app, also verify the published GitHub assets using the [verification procedure](../../../docs/releasing.md#verify-a-release).

## Recover from a failed publish

Check the registry first. If the requested version is already published, verify it and do not republish. For a transient SDK failure, rerun the failed jobs for the same tag with `gh run rerun <run-id> --failed`. For the app, follow the [recovery steps](../../../docs/releasing.md#validate-and-publish). Never replace public assets.

If source, packaging or workflow changes are needed, land them through a PR, agree a new version with the user and release that version. Never move, delete or decorate a release tag.

## Notes specific to this repo

- The app package published from the repo root is `@pimote/pimote`.
- The installed binary name remains `pimote`.
- The app publish workflow performs a packed-install smoke test before publish.
- Local deployment uses installed package releases under `~/.local/share/pimote/`. It has its own
  install path (`make deploy`), but it is **not** isolated from publishing: a local deployment reads
  its version from the packed `package.json` and compares it against the npm registry, so a
  locally-deployed build older than the latest published version will show the update banner. That
  is correct behaviour — the remedy is `make deploy` from an updated tree rather than an npm
  install, and the banner copy is deliberately install-method-agnostic. Keep it that way: do not add
  an `npm i -g` hint to `UpdateBanner.svelte`, since it would be wrong for source-based deployments.

## Response pattern

When using this skill:

1. identify whether the release target is **app** or **sdk**
2. determine the requested version; ask before choosing a bump
3. if a bump is required, run the root npm version command on a task branch
4. validate and repair synchronization if needed
5. if bumped or repaired, land the version files through a PR
6. create and push the target tag on the release commit
7. check the target Actions run
8. confirm the target npm version once published
