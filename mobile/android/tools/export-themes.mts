import { mkdir, writeFile } from 'node:fs/promises';
import { ThemeCatalog } from '../../../server/src/theme-catalog.js';
import { uiTheme } from '../../../server/src/theme-preferences.js';

const catalog = new ThemeCatalog({
  builtinThemes: [],
  extensionFiles: [],
  userFile: '',
  reader: { read: async () => '{"version":1,"themes":[]}' },
  defaultThemeId: 'pimote/dark',
});
const { themes } = await catalog.load();
const output = new URL('../client/src/main/resources/pimote/', import.meta.url);
await mkdir(output, { recursive: true });
for (const name of ['light', 'dark']) {
  const theme = themes.find((entry) => entry.id === `pimote/${name}`);
  if (!theme) {
    throw new Error(`Missing built-in ${name} theme`);
  }
  await writeFile(new URL(`${name}.json`, output), JSON.stringify(uiTheme(theme), null, 2) + '\n');
}
