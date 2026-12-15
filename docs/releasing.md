# Releasing Pimote

One `pimote-v<version>` tag releases the portable app and `@pimote/pimote` from the same commit. The SDK has a separate `sdk-v<version>` workflow. For installing or migrating a server, see [Updates](shipped/updates.md).

## Desktop previews

Push the tested commit to `origin/electrobun` to run **Electrobun preview**. The [workflow](../.github/workflows/electrobun-preview.yml) publishes the three portable archives and `SHA256SUMS` as a GitHub prerelease tagged `electrobun-preview-<short-sha>` only after the native smoke tests pass. The tag points to the branch commit, not main. This does not bump versions, publish to npm, sign an update manifest or change GitHub Latest. Install each preview in its own folder. To test a remote server, use the extracted launcher's `--connect <origin>` option.

On macOS the packager ad-hoc signs the finished app. The Mac runner verifies the extracted bundle with `codesign --verify --deep --strict` and opens it via Launch Services against a local test page. This checks integrity and native WebView startup, not Gatekeeper approval of a browser download. Developer ID signing and notarization are separate from the updater's release signature.

## Signing setup

Before the first app release, restrict creation of `pimote-v*` tags to release maintainers. Create a GitHub Actions environment named `release`, restrict deployments to those tags, and require approval. Configure npm trusted publishing for `@pimote/pimote` with `publish-pimote.yml`. The npm job uses OIDC, not the signing environment.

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

1. Synchronize versions from the repository root with `npm version <version> --no-git-tag-version`. Review and commit the manifests and lockfile together. Keep the migration guidance in `docs/shipped/updates.md` current.
2. Run **Publish @pimote/pimote** manually on the release commit for a build-only rehearsal. It runs the signing contract with temporary test keys, tests the packed npm installation and the upgrade from npm `latest` without Bun, and builds and smoke-tests the native archives on Linux x64, macOS arm64 and Windows x64. **Desktop packages** can also run alone. Neither manual runs nor pull requests publish.
3. Push exactly `pimote-v<version>` on that commit. Review the build results and the commit before approving the `release` environment. The workflow checks each archive's version, target and pinned key, signs the release manifest, and verifies it before creating a GitHub Release. It downloads the public assets again and verifies them before publishing the exact tested npm tarball. A prerelease such as `1.2.3-rc.1` becomes a GitHub prerelease and npm `next`; a stable version becomes GitHub Latest and npm `latest`.
4. Check the GitHub Release and `npm view @pimote/pimote dist-tags`. If only npm publication failed, confirm the version isn't already on npm, fix the publishing configuration, then re-run `verify` and its dependent jobs on the original run to recheck the existing GitHub assets and release channel. If an upload left a draft, inspect and resolve it before retrying. Never move a published tag or replace public assets. Fix source changes in a new version.

## Verify a release

From the matching tag's checkout, using the independently trusted `verification.pem`:

```bash
tag="pimote-v$(node -p "require('./package.json').version")"
assets=$(mktemp -d)
gh release download "$tag" --dir "$assets"
PIMOTE_RELEASE_PUBLIC_KEY="$(<verification.pem)" node scripts/release.mjs verify "$tag" "$assets"
```

The verifier uses Node and `tar` and prints the authenticated channel. `release.json.sig` is the raw Ed25519 signature over the exact bytes of `release.json`. The schema-1 manifest records the version, channel, names, byte counts and SHA-256 hashes of the three portable archives and npm tarball. `SHA256SUMS` is for convenience; checksums alone do not authenticate a release. This signature does not replace platform code signing or notarization.
