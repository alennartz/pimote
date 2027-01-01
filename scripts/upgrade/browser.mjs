import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const draft = 'Unsent before upgrade\nSecond line';

async function seedDraft(page, previousRoot, chatId) {
  // Run the old writer in this tab, before any new client code can read storage.
  const source = await readFile(join(previousRoot, 'client/src/lib/stores/persistence.ts'), 'utf8');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString('base64')}`;
  await page.route('/seed-draft', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
  await page.goto('/seed-draft');
  return page.evaluate(
    async ({ url, id, text }) => {
      const persistence = await import(url);
      persistence.setSessionDraft(id, { text });
      return persistence.getSessionDraft(id).text === text;
    },
    { url: moduleUrl, id: chatId, text: draft },
  );
}

export async function validateBrowser({ baseUrl, id, serverId, username, previousRoot, marker = 'Upgrade continuity probe' }) {
  const { origin, hostname, protocol } = new URL(baseUrl);
  if (protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) {
    throw new Error('Expected a loopback test server');
  }
  const chatId = serverId ? `${serverId}~${id}` : id;
  const executablePath = process.env.CHROME_PATH || (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
  const browser = await chromium.launch({ executablePath });
  const results = [];
  try {
    for (const { name, path, checkDraft } of [
      { name: 'Old session deep link', path: '/sessions/' },
      { name: 'Unsent session draft', path: '/conversations/', checkDraft: true },
    ]) {
      // A fresh profile prevents a fallback to the last selected chat from passing the deep-link check.
      const user = checkDraft ? username : `upgrade-${crypto.randomUUID()}`;
      const page = await browser.newPage({
        baseURL: origin,
        serviceWorkers: 'block',
        storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'pimote:user', value: user }] }] },
      });
      page.setDefaultTimeout(10_000);
      let detail = 'Previous client could not persist the draft';
      try {
        if (checkDraft && !(await seedDraft(page, previousRoot, chatId))) {
          throw new Error(detail);
        }
        detail = `${path}<id> did not open the seeded transcript`;
        await page.goto(path + encodeURIComponent(chatId));
        await page.locator('[data-message-key]').filter({ hasText: marker }).first().waitFor();
        const displayed = decodeURIComponent(new URL(page.url()).pathname.split('/').at(-1));
        if (serverId ? displayed !== chatId : displayed.split('~').at(-1) !== id) {
          throw new Error(detail);
        }
        if (checkDraft) {
          detail = 'The seeded transcript opened but the previous draft was not restored in the composer';
          await page.waitForFunction((text) => document.querySelector('#conversation-composer')?.value === text, draft);
        }
        results.push({ name, ok: true });
      } catch {
        results.push({ name, ok: false, detail });
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  return results;
}
