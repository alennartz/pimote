import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';

export async function validateBrowser({ baseUrl, id, serverId, marker }) {
  const { origin, hostname, protocol } = new URL(baseUrl);
  if (protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) {
    throw new Error('Expected a loopback test server');
  }
  const chatId = `${serverId}~${id}`;
  const executablePath = process.env.CHROME_PATH || (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
  const browser = await chromium.launch({ executablePath });
  try {
    // A fresh profile prevents a fallback to the last selected chat from passing the deep-link check.
    const user = `upgrade-${crypto.randomUUID()}`;
    const page = await browser.newPage({
      baseURL: origin,
      serviceWorkers: 'block',
      storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'pimote:user', value: user }] }] },
    });
    page.setDefaultTimeout(10_000);
    await page.goto(`/conversations/${encodeURIComponent(chatId)}`);
    await page.locator('[data-message-key]').filter({ hasText: marker }).first().waitFor();
    return decodeURIComponent(new URL(page.url()).pathname) === `/conversations/${chatId}`;
  } finally {
    await browser.close();
  }
}
