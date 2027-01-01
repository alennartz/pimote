# Agent runtime

`p-agents.tgz` contains the ESM runtime, declarations, embedded Second Brain workflows, memory guides, Web extension and Granite adapter. The package manifest's `sources` field records the source commits. Pimote supplies the runtime's peers so npm installs platform-specific database binaries for the target machine, not the build host.

To refresh, check out the desired commits in clean sibling repositories `../second-brain` and `../p-agents`. From Pimote:

```sh
npm ci --prefix ../second-brain --workspaces=false --ignore-scripts
npm ci --prefix ../p-agents --ignore-scripts
npm run vendor:agents
npm run prepare --workspace=client
npm run build
bash scripts/smoke-package.sh "$(npm pack --ignore-scripts --silent)"
```

Review `hostDependencies` and `webDependencies` in `node_modules/p-agents/package.json` against Pimote's runtime dependencies. Commit `vendor/p-agents.tgz`, `package-lock.json` and any changed manifest together. Normal builds and releases use the checked-in archive without refreshing it.

When changing the Granite adapter's dependencies, regenerate its standalone lock with `npm install --workspaces=false --package-lock-only --ignore-scripts` in `second-brain/packages/granite-onnx` before committing Second Brain. Pimote uses this lock for the separate CPU runtime cache, keyed by platform, architecture and adapter plus lock contents.
