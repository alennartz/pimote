import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const source = new URL('../', import.meta.url);
const nativePanUtility = /@utility pan-x\s*\{\s*overflow-x: auto;\s*overflow-y: hidden;\s*scrollbar-width: none;/;
const horizontalOverflow = /\boverflow(?:-x|-inline)?\s*:\s*(?:auto|scroll)\b|\boverflow(?:-x)?-(?:auto|scroll)\b/;

it('routes horizontal scrollbars through ScrollArea', () => {
  const violations = readdirSync(fileURLToPath(source), { recursive: true, encoding: 'utf8' }).flatMap((path) => {
    if (!/\.(?:svelte|css)$/.test(path) || path.startsWith('lib/components/ui/scroll-area/')) {
      return [];
    }
    const file = readFileSync(new URL(path, source), 'utf8');
    const rules = path === 'routes/layout.css' ? file.replace(nativePanUtility, '') : file;
    return horizontalOverflow.test(rules) ? [path] : [];
  });
  expect(violations, 'Use the shared ScrollArea for horizontal scrollbars. Use pan-x for unadorned touch panning.').toEqual([]);
});
