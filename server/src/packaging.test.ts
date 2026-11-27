import { describe, it, expect } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// `make deploy` packs the *root* @pimote/pimote package and installs it
// standalone. Only the root package.json `dependencies` are installed, so any
// bare import reachable from server runtime code must be declared there.
// Workspace-hoisted deps in dev mask missing entries — this test can't.

const serverSrcDir = join(import.meta.dirname);

async function listSourceFiles(dir: string): Promise<Array<string>> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: Array<string> = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listSourceFiles(path)));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      files.push(path);
    }
  }
  return files;
}

function runtimeBareImports(source: string): Array<string> {
  // Type-only imports/re-exports are erased at compile time and create no
  // runtime dependency.
  const runtime = source.replaceAll(/(import|export)\s+type\s+[\s\S]*?from\s*['"][^'"]+['"];?/g, '');
  const specifiers = new Set<string>();
  for (const statement of runtime.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*;/g)) {
    const specifier = statement[0].match(/\bfrom\s*['"]([^'"]+)['"]/) ?? statement[0].match(/\bimport\s*['"]([^'"]+)['"]/);
    if (specifier) {
      specifiers.add(specifier[1]);
    }
  }
  for (const match of runtime.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.add(match[1]);
  }
  for (const match of runtime.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.add(match[1]);
  }
  return Array.from(specifiers).flatMap((spec) =>
    !spec.startsWith('node:') && !spec.startsWith('.') && spec !== 'vitest' ? [spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]] : [],
  );
}

describe('packed root package declares all server runtime dependencies', () => {
  const rootPackagePath = join(serverSrcDir, '..', '..', 'package.json');

  it('every bare import in server/src is in the root package.json dependencies', async () => {
    const rootPackageJson = JSON.parse(await readFile(rootPackagePath, 'utf8')) as { dependencies: Record<string, string> };
    const declared = new Set(Object.keys(rootPackageJson.dependencies));

    const files = await listSourceFiles(serverSrcDir);
    expect(files.length).toBeGreaterThan(0);

    const undeclared = new Map<string, Array<string>>();
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      for (const spec of runtimeBareImports(source)) {
        if (!declared.has(spec)) {
          const relative = file.slice(serverSrcDir.length + 1);
          const list = undeclared.get(spec) ?? [];
          list.push(relative);
          undeclared.set(spec, list);
        }
      }
    }

    expect([...undeclared.entries()].map(([spec, files]) => `${spec} (${files.join(', ')})`)).toEqual([]);
  });

  it('does not require a consumer install hook for dependency patches', async () => {
    const rootPackageJson = JSON.parse(await readFile(rootPackagePath, 'utf8')) as {
      files: Array<string>;
      scripts: Record<string, string>;
    };

    expect(rootPackageJson.scripts.postinstall).toBeUndefined();
    expect(rootPackageJson.files).not.toContain('scripts/postinstall-patches.mjs');
    expect(rootPackageJson.files).not.toContain('patches/*.patch');
  });

  it('bundles the exact pi runtime targeted by the settlement patch', async () => {
    const rootPackageJson = JSON.parse(await readFile(rootPackagePath, 'utf8')) as {
      dependencies: Record<string, string>;
      bundleDependencies: Array<string>;
    };
    const piPackage = '@earendil-works/pi-coding-agent';
    const piVersion = rootPackageJson.dependencies[piPackage];

    expect(piVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(rootPackageJson.bundleDependencies).toContain(piPackage);

    const patchFiles = await readdir(join(serverSrcDir, '..', '..', 'patches'));
    expect(patchFiles).toContain(`@earendil-works+pi-coding-agent+${piVersion}.patch`);
  });

  it('includes the preamble override in both Pi runtime artifacts', async () => {
    const rootPackageJson = JSON.parse(await readFile(rootPackagePath, 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const piVersion = rootPackageJson.dependencies['@earendil-works/pi-coding-agent'];
    const patchPath = join(serverSrcDir, '..', '..', 'patches', `@earendil-works+pi-coding-agent+${piVersion}.patch`);
    const patch = await readFile(patchPath, 'utf8');
    const addedLines = patch
      .split(/\r?\n/)
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n');

    expect(patch).toContain('dist/core/system-prompt.js');
    expect(patch).toContain('dist/bundle/chunks/');
    expect(patch).toContain('-        if (!SYSTEM_PROMPT_SECTION_NAME.test(name) || name === "preamble") {');
    expect(addedLines).toContain('+        if (!SYSTEM_PROMPT_SECTION_NAME.test(name)) {');
    expect(addedLines).toContain('+            customSections.preamble ??');
    expect(addedLines).toContain('+        if (content && name !== "preamble")');
    expect(addedLines).toContain('if(!SYSTEM_PROMPT_SECTION_NAME.test(name))throw new Error');
    expect(addedLines).toContain('promptSections.preamble=customSections.preamble??');
    expect(addedLines).toContain('content&&name!=="preamble"&&(promptSections[name]=content);');
  });
});
