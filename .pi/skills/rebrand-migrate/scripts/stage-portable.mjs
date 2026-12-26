#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { access, chmod, constants, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildBrandContext, exists, parseCommonArgs } from './lib.mjs';

const execFileAsync = promisify(execFile);

const USAGE = `Usage: node stage-portable.mjs --release-json <path> --release-sig <path> --archive <path> --pubkey-file <path> [options]

Verify an Ed25519-signed release.json + portable archive against an
independently pinned public key and extract the Bun portable Apiary tree into
a dedicated writable directory. Dry-run by default; pass --apply to extract.

Options:
  --release-json <path>   Path to release.json manifest (required)
  --release-sig <path>    Path to raw 64-byte Ed25519 release.json.sig (required)
  --archive <path>        Path to downloaded apiary-<target>.tar.gz archive (required)
  --pubkey-file <path>    Path to pinned Ed25519 public key (PEM or 32-byte raw/hex/base64) (required)
  --target <target>       Target triple (default: auto-detected linux-x64 / macos-arm64 / win-x64)
  --portable-dir <path>   Destination writable install dir (default: $XDG_DATA_HOME/apiary/portable)
  --apply                 Extract and verify launcher (default: verify only)
  --home <path>           Override home directory
  --json                  Emit machine-readable JSON
  -h, --help              Show this help
`;

export function detectTarget() {
  const key = `${process.platform}-${process.arch}`;
  const map = {
    'linux-x64': 'linux-x64',
    'darwin-arm64': 'macos-arm64',
    'win32-x64': 'win-x64',
  };
  return map[key] ?? key;
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function loadEd25519PublicKey(rawBuffer) {
  const text = rawBuffer.toString('utf8').trim();
  if (text.includes('BEGIN PUBLIC KEY')) {
    return createPublicKey(text);
  }
  let rawBytes = rawBuffer;
  if (rawBuffer.length !== 32) {
    if (/^[0-9a-f]{64}$/i.test(text)) {
      rawBytes = Buffer.from(text, 'hex');
    } else {
      const decoded = Buffer.from(text, 'base64');
      if (decoded.length === 32) {
        rawBytes = decoded;
      } else {
        throw new Error('Ed25519 public key must be PEM, 32 raw bytes, 64-char hex, or base64');
      }
    }
  }
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, rawBytes]), format: 'der', type: 'spki' });
}

export function findPortableAsset(manifest, target) {
  const assets = manifest?.portable?.assets ?? manifest?.assets;
  if (Array.isArray(assets)) {
    const matches = assets.filter((a) => a && typeof a === 'object' && a.target === target);
    if (matches.length > 1) {
      throw new Error(`Expected a unique portable asset for target ${target}, found ${matches.length}`);
    }
    return matches[0];
  }
  if (assets && typeof assets === 'object' && target in assets) {
    return assets[target];
  }
  return undefined;
}

export async function verifyReleaseAndArchive({ releaseJsonPath, releaseSigPath, archivePath, pubkeyFile, target }) {
  const releaseBytes = await readFile(releaseJsonPath);
  const sigBytes = await readFile(releaseSigPath);
  const pubkeyBytes = await readFile(pubkeyFile);
  const publicKey = loadEd25519PublicKey(pubkeyBytes);

  if (sigBytes.length !== 64) {
    throw new Error(`Expected 64-byte raw Ed25519 signature, got ${sigBytes.length} bytes`);
  }
  const sigOk = cryptoVerify(null, releaseBytes, publicKey, sigBytes);
  if (!sigOk) {
    throw new Error('Ed25519 signature verification failed for release.json');
  }

  const manifest = JSON.parse(releaseBytes.toString('utf8'));
  if (manifest.schema !== undefined && manifest.schema !== 1) {
    throw new Error(`Unsupported release.json schema: ${manifest.schema}`);
  }
  const resolvedTarget = target || detectTarget();
  const asset = findPortableAsset(manifest, resolvedTarget);
  if (!asset) {
    throw new Error(`No portable asset found in release.json for target ${resolvedTarget}`);
  }

  const expectedName = asset.name ?? asset.filename;
  const archiveBase = resolve(archivePath).split('/').at(-1);
  if (expectedName && archiveBase !== expectedName) {
    throw new Error(`Archive filename mismatch: expected ${expectedName}, got ${archiveBase}`);
  }

  const archiveInfo = await stat(archivePath);
  if (typeof asset.size === 'number' && archiveInfo.size !== asset.size) {
    throw new Error(`Archive size mismatch: expected ${asset.size} bytes, got ${archiveInfo.size}`);
  }

  const archiveBytes = await readFile(archivePath);
  const actualSha = createHash('sha256').update(archiveBytes).digest('hex');
  const expectedSha = String(asset.sha256 ?? '').toLowerCase();
  if (!expectedSha || actualSha !== expectedSha) {
    throw new Error(`Archive SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
  }

  return {
    version: manifest.version,
    channel: manifest.channel ?? null,
    target: resolvedTarget,
    assetName: expectedName ?? archiveBase,
    size: archiveInfo.size,
    sha256: actualSha,
    migration: manifest.migration ?? null,
  };
}

async function resolveExtractedRoot(extractDir) {
  const launcherName = process.platform === 'win32' ? 'apiary.cmd' : 'apiary';
  if (await exists(join(extractDir, launcherName))) {
    return extractDir;
  }
  const entries = (await readdir(extractDir, { withFileTypes: true })).filter((e) => e.isDirectory());
  if (entries.length === 1 && (await exists(join(extractDir, entries[0].name, launcherName)))) {
    return join(extractDir, entries[0].name);
  }
  throw new Error(`Extracted portable archive does not contain top-level ${launcherName} launcher`);
}

export async function stagePortable(options) {
  for (const [key, flag] of [
    ['releaseJson', '--release-json'],
    ['releaseSig', '--release-sig'],
    ['archive', '--archive'],
    ['pubkeyFile', '--pubkey-file'],
  ]) {
    if (!options[key]) {
      throw new Error(`Missing required argument: ${flag}`);
    }
  }

  const ctx = buildBrandContext(options);
  const portableDir = resolve(options.portableDir || join(ctx.toDirs.data, 'portable'));
  const verified = await verifyReleaseAndArchive({
    releaseJsonPath: resolve(options.releaseJson),
    releaseSigPath: resolve(options.releaseSig),
    archivePath: resolve(options.archive),
    pubkeyFile: resolve(options.pubkeyFile),
    target: options.target,
  });

  if (!options.apply) {
    return { applied: false, portableDir, launcher: join(portableDir, 'apiary'), ...verified };
  }

  const parent = dirname(portableDir);
  await mkdir(parent, { recursive: true });
  const stagingDir = join(parent, `.apiary-portable-stage-${process.pid}-${Date.now()}`);
  await mkdir(stagingDir, { recursive: true });
  try {
    await execFileAsync('tar', ['-xzf', resolve(options.archive), '-C', stagingDir]);
    const extractedRoot = await resolveExtractedRoot(stagingDir);
    const launcher = join(extractedRoot, process.platform === 'win32' ? 'apiary.cmd' : 'apiary');
    if (process.platform !== 'win32') {
      await chmod(launcher, 0o755);
      await access(launcher, constants.X_OK);
    }

    const previousDir = `${portableDir}.prev-${process.pid}-${Date.now()}`;
    const hadPrevious = await exists(portableDir);
    if (hadPrevious) {
      await rename(portableDir, previousDir);
    }
    try {
      await rename(extractedRoot, portableDir);
      if (hadPrevious) {
        await rm(previousDir, { recursive: true, force: true });
      }
    } catch (error) {
      if (hadPrevious && !(await exists(portableDir))) {
        await rename(previousDir, portableDir).catch(() => undefined);
      }
      throw error;
    }
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }

  return {
    applied: true,
    portableDir,
    launcher: join(portableDir, process.platform === 'win32' ? 'apiary.cmd' : 'apiary'),
    ...verified,
  };
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2), {
    releaseJson: { flag: '--release-json', type: 'string', default: undefined },
    releaseSig: { flag: '--release-sig', type: 'string', default: undefined },
    archive: { flag: '--archive', type: 'string', default: undefined },
    pubkeyFile: { flag: '--pubkey-file', type: 'string', default: undefined },
    target: { flag: '--target', type: 'string', default: undefined },
    portableDir: { flag: '--portable-dir', type: 'string', default: undefined },
  });
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const result = await stagePortable(options);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const mode = result.applied ? 'STAGED' : 'VERIFIED (DRY RUN)';
  console.log(`[${mode}] Apiary ${result.version} (${result.target}) sha256=${result.sha256}`);
  console.log(`Portable directory: ${result.portableDir}`);
  console.log(`Launcher: ${result.launcher}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
