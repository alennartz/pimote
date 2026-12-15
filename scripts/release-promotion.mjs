import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// The signing and publishing jobs use the pinned Node distribution without npm ci.
const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const semver = createRequire(join(globalRoot, 'npm', 'package.json'))('semver');

export function assertCanPromote(version, channel, distTags, releaseTags) {
  if (!semver.valid(version) || channel !== (semver.prerelease(version) ? 'next' : 'latest')) {
    throw new Error(`Invalid ${channel} candidate: ${version}`);
  }
  if (!semver.valid(distTags.latest)) {
    throw new Error('Could not determine npm latest');
  }
  const current = distTags[channel];
  if (current !== undefined && !semver.gt(version, current)) {
    throw new Error(`Cannot promote ${version}: npm ${channel} is already ${current}`);
  }
  for (const tag of releaseTags) {
    if (!tag.startsWith('pimote-v')) {
      continue;
    }
    const published = new semver.SemVer(tag.slice('pimote-v'.length));
    // An npm-only retry downloads its own release, but must not pass a newer one.
    if ((published.prerelease.length ? 'next' : 'latest') === channel && semver.gt(published, version)) {
      throw new Error(`Cannot promote ${version}: GitHub already has ${tag}`);
    }
  }
}

if (import.meta.main) {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const distTags = execFileSync('npm', ['view', '@pimote/pimote', 'dist-tags', '--prefer-online', '--json'], { encoding: 'utf8' });
  const releaseTags = execFileSync('gh', ['api', '--paginate', 'repos/{owner}/{repo}/releases?per_page=100', '--jq', '.[] | select(.draft == false) | .tag_name'], {
    encoding: 'utf8',
  });
  assertCanPromote(version, process.argv[2], JSON.parse(distTags), releaseTags.trim().split('\n'));
}
