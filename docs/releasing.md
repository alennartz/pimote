# Releasing Pimote

One `pimote-v<version>` tag releases the desktop installers, portable archives and `@pimote/pimote` from the same commit. The SDK has a separate `sdk-v<version>` workflow. For installing or migrating a server, see [Updates](shipped/updates.md).

## Desktop previews

Use the PR run's `release-<OS>-<architecture>` artifacts for development builds. Pushing a branch alone does not publish anything. To publish a public preview with maintainer authorization, select a trusted branch containing [Electrobun preview](../.github/workflows/electrobun-preview.yml) and run:

```sh
gh workflow run electrobun-preview.yml --ref <branch>
```

If the workflow isn't on the default branch yet, push a dedicated build tag pointing to the pushed commit you want to preview:

```sh
commit=$(git rev-parse HEAD)
git push origin "$commit:refs/tags/electrobun-preview-build-$commit"
```

Both triggers build and smoke-test the desktop installers and portable archives and publish `electrobun-preview-<short-sha>` with both sets of assets and `SHA256SUMS`. They do not bump versions, publish to npm, trigger Android release builds, sign an update manifest, or change GitHub Latest. Installing a preview replaces an existing installed copy of Pimote. Use a portable archive in a separate directory to keep the app files separate. To test a remote server, choose **Connect** in the title bar.

On macOS the packager ad-hoc signs the finished app. The Mac runner verifies the extracted bundle with `codesign --verify --deep --strict` and opens it via Launch Services against a local test page. This checks integrity and native WebView startup, not Gatekeeper approval of a browser download. Developer ID signing and notarization are separate from the updater's release signature.

## Signing setup

Before the first app release, restrict creation of `pimote-v*` tags to release maintainers. Create a GitHub Actions environment named `release`, restrict deployments to those tags, and require approval. Restrict the `npm` environment to `pimote-v*` and `sdk-v*` tags. Configure npm trusted publishing for `@pimote/pimote` with `publish-pimote.yml` and the `npm` environment. The signing job has read-only repository access. GitHub release creation and npm OIDC publishing run in separate jobs without checking out source.

Generate an Ed25519 key pair **once**, in a private directory outside the checkout. Use an authenticated GitHub CLI with the intended repository selected explicitly:

```bash
umask 077
openssl genpkey -algorithm Ed25519 -out signing.pem
openssl pkey -in signing.pem -pubout -out verification.pem
gh secret set PIMOTE_RELEASE_PRIVATE_KEY --env release --repo alennartz/pimote < signing.pem
gh variable set PIMOTE_RELEASE_PUBLIC_KEY --repo alennartz/pimote < verification.pem
```

Keep the unencrypted PKCS#8 private key in secure backup storage; never commit it or make it available to builds. Publish the SPKI public key through a trusted channel for independent verification. The public key is a **repository variable** so all three native builds can pin it. Only the isolated signing step receives the **environment secret**. Builds without a public key cannot perform authenticated portable updates. Replacing the key breaks trust for existing installations; plan an authenticated migration before rotation.

## Validate and publish

1. Agree the version and release target with the maintainer. Synchronize versions from the repository root with `npm version <version> --no-git-tag-version`. Land the manifests and lockfile together through a PR after all required checks pass. Verify the squash commit on `origin/main` and confirm the release before tagging.
2. Run **Publish @pimote/pimote** manually on the release commit for a build-only rehearsal. It tests signing with temporary keys, builds and smoke-tests Linux x64, macOS arm64 and Windows x64 archives, and upgrades a Node-only service to the tested npm package and then the Linux archive. Node 22 starts with 0.17.1, the last stable release before the Node 26 requirement. The repository's pinned Node runs the upgrade from npm `latest`. **Desktop packages** can also run alone. Neither rehearsal publishes.
3. Push exactly `pimote-v<version>` on that commit. Review the builds and the commit before approving the `release` environment. The workflow verifies the tag, main ancestry and archive metadata, signs the release manifest and creates a GitHub Release. It downloads the public assets, compares the manifest with the one signed in this run and verifies the signature and each archive before publishing the npm tarball. A prerelease such as `1.2.3-rc.1` becomes a GitHub prerelease and npm `next`; a stable version becomes GitHub Latest and npm `latest`.
4. Check the GitHub Release and `npm view @pimote/pimote dist-tags`. Never move a release tag or replace public assets. Fix source or workflow changes in a new version.

### Retry a failed release

Inspect GitHub (including drafts) and npm before retrying. If the version is already published, verify it instead of publishing again. Use the original run and tag:

- Before a GitHub Release exists, resolve any partial draft. Re-run the failed build jobs or, if the builds succeeded, re-run `sign` and its dependent jobs. If the build artifacts have expired, re-run the full workflow.
- Once the GitHub Release is public, re-run **only** `verify` and its dependent jobs. This fetches the existing signed assets and checks the distribution channel again. Do not re-run `publish` alone.

Publication jobs only accept artifacts created in the same run attempt as their preceding signature or verification check.

## Verify a release

From the matching tag's checkout, using the independently trusted `verification.pem`:

```bash
tag="pimote-v$(node -p "require('./package.json').version")"
assets=$(mktemp -d)
gh release download "$tag" --dir "$assets"
PIMOTE_RELEASE_PUBLIC_KEY="$(<verification.pem)" node scripts/release.mjs verify "$tag" "$assets"
```

The verifier uses Node and `tar` and prints the authenticated channel. `release.json.sig` is the raw Ed25519 signature over the exact bytes of `release.json`. The schema-1 manifest records the version, channel, names, byte counts and SHA-256 hashes of the three desktop installers, three portable archives and npm tarball. `SHA256SUMS` is for convenience; checksums alone do not authenticate a release. This signature does not replace platform code signing or notarization.
