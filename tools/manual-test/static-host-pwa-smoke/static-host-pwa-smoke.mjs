#!/usr/bin/env node
// PWA-side smoke for the static-resources topic.
//
// Drives the client-side behaviours that the test review (`docs/reviews/
// static-resources-tests.md`) deferred to manual testing:
//   - Session actions renders Card.href as a clickable <a>.
//   - Service worker passes /s/* through to the network unmodified.
//   - Desktop opens a new tab. On mobile, Back returns to the session.
//
// See README.md alongside this file.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve as pathResolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { seedSessionDir } from '../lib/session-dir.mjs';
import { makeBrowserHelpers, revealHomeSession } from '../lib/browser.mjs';

const REPO_ROOT = pathResolve(new URL('../../../', import.meta.url).pathname);
const PIMOTE_BIN = join(REPO_ROOT, 'bin', 'pimote.js');
const { browser } = makeBrowserHelpers({ session: `static-host-pwa-smoke-${randomUUID()}`, log });

let failures = 0;
function assert(cond, msg) {
  if (cond) {
    console.log(`  ✓ ${msg}`);
  } else {
    console.error(`  ✗ ${msg}`);
    failures++;
  }
}
function section(name) {
  console.log(`\n[pwa-smoke] ${name}`);
}
function log(...args) {
  console.log('[pwa-smoke]', ...args);
}

async function waitForListening(child, port, logPath) {
  // Polls the HTTP server until it responds, with a hard timeout.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`pimote exited early with code ${child.exitCode}; see ${logPath}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
      if (res.status < 500) {
        return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => {
      setTimeout(r, 200);
    });
  }
  throw new Error(`pimote did not start listening on :${port} within 30s; see ${logPath}`);
}

function startPimote({ port, sandboxHome, logPath }) {
  const env = {
    ...process.env,
    HOME: sandboxHome,
    XDG_CONFIG_HOME: join(sandboxHome, '.config'),
    XDG_STATE_HOME: join(sandboxHome, '.local', 'state'),
    XDG_DATA_HOME: join(sandboxHome, '.local', 'share'),
    XDG_CACHE_HOME: join(sandboxHome, '.cache'),
    PI_CODING_AGENT_DIR: join(sandboxHome, '.pi', 'agent'),
    PIMOTE_CONFIG_PATH: join(sandboxHome, '.config', 'pimote', 'config.json'),
    NODE_ENV: 'production',
  };
  const child = spawn(process.execPath, [PIMOTE_BIN, '--loopback'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tee = async (chunk) => {
    await appendFile(logPath, chunk).catch(() => {});
  };
  child.stdout.on('data', (chunk) => {
    void tee(chunk);
  });
  child.stderr.on('data', (chunk) => {
    void tee(chunk);
  });
  return child;
}

async function stopPimote(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  child.kill('SIGTERM');
  await Promise.race([
    once(child, 'exit'),
    new Promise((r) => {
      setTimeout(r, 5000);
    }),
  ]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
}

function abCmd(args, { timeoutMs = 20_000, ...options } = {}) {
  return browser(args, { timeoutMs, ...options });
}

async function main() {
  console.log('[pwa-smoke] static-host PWA-side smoke');

  // ---- sandbox ----
  const sandboxHome = await mkdtemp(join(tmpdir(), 'static-host-pwa-smoke-'));
  const xdgConfig = join(sandboxHome, '.config');
  const xdgState = join(sandboxHome, '.local', 'state');
  await mkdir(join(xdgConfig, 'pimote'), { recursive: true });
  await mkdir(xdgState, { recursive: true });

  const scanRoot = join(sandboxHome, 'projects');
  const workspaceDir = join(scanRoot, 'test-project');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(join(workspaceDir, '.git'), { recursive: true });
  await writeFile(join(workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const bundleDir = join(workspaceDir, 'bundle');
  await mkdir(bundleDir, { recursive: true });
  await writeFile(
    join(bundleDir, 'index.html'),
    '<!doctype html><html><head><meta charset="utf-8"><title>Smoke Bundle</title></head>' + '<body><h1 id="bundle-marker">STATIC-HOST-SMOKE-OK</h1></body></html>\n',
  );

  const port = await new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Unable to read the temporary listener port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
    server.on('error', reject);
  });

  const configPath = join(xdgConfig, 'pimote', 'config.json');
  await writeFile(configPath, JSON.stringify({ roots: [scanRoot], port, bufferSize: 100, updateCheck: false }, null, 2));

  const storeDir = join(xdgState, 'pimote', 'static-host');
  const logPath = join(sandboxHome, 'pimote.log');

  log('sandbox HOME =', sandboxHome);
  log('port         =', port);

  let child;
  try {
    // ============================================================
    section('Fabricate a pi session jsonl on disk');
    // ============================================================
    // Bypass the WS open-then-close dance: pi only persists a session
    // jsonl once it has content, but `SessionManager.list` (used by
    // WorkspaceIndex) discovers sessions purely by reading jsonl files on
    // disk. Writing a minimal `session` record with a known id is
    // enough for pimote to enumerate it and for the static-host
    // extension to fire `session_start` on open.
    const sessionId = randomUUID();
    // SDK-exact encoding (resolve-first); see tools/manual-test/lib/session-dir.mjs.
    const sessionDir = seedSessionDir(join(sandboxHome, '.pi', 'agent', 'sessions'), workspaceDir);
    await mkdir(sessionDir, { recursive: true });
    const isoNow = new Date().toISOString();
    const filenameStamp = isoNow.replaceAll(':', '-');
    const sessionPath = join(sessionDir, `${filenameStamp}_${sessionId}.jsonl`);
    await writeFile(
      sessionPath,
      JSON.stringify({
        type: 'session',
        version: 3,
        id: sessionId,
        timestamp: isoNow,
        cwd: workspaceDir,
      }) + '\n',
    );
    assert(true, `seeded pi session ${sessionPath}`);

    // ============================================================
    section('Seed static-host store for the session');
    // ============================================================
    await mkdir(storeDir, { recursive: true });
    const slug = 'static-host-pwa-smoke-bundle';
    const storeFile = join(storeDir, `${sessionId}.json`);
    await writeFile(
      storeFile,
      JSON.stringify(
        {
          version: 1,
          entries: [
            {
              slug,
              folderPath: bundleDir,
              cardMetadata: { title: 'Smoke Bundle Card', tag: 'smoke', color: 'accent' },
            },
          ],
        },
        null,
        2,
      ),
    );
    assert(true, `seeded ${storeFile}`);

    // ============================================================
    section('Boot pimote');
    // ============================================================
    child = startPimote({ port, sandboxHome, logPath });
    await waitForListening(child, port, logPath);
    log('pimote listening');

    // ============================================================
    section('Drive the PWA via agent-browser');
    // ============================================================
    const baseUrl = `http://127.0.0.1:${port}`;

    await abCmd(['close'], { allowFailure: true }); // make sure no stale browser
    await abCmd(['open', `${baseUrl}/`]);
    // The PWA opens a long-lived WebSocket so networkidle never fires.
    // Use a fixed delay for SW registration + initial hydrate.
    await abCmd(['wait', '3000']);

    log('opening the seeded session');
    await abCmd(['click', await revealHomeSession(abCmd, workspaceDir, '0 msgs')]);
    await abCmd(['wait', '3000']);

    // ============================================================
    section('Verify Session actions renders <a href> for the card');
    await abCmd(['click', 'button[aria-label="Session actions"]']);
    await abCmd(['wait', '[role="dialog"] a[href^="/s/"]']);
    // ============================================================
    const expectedHref = `/s/${slug}/`;
    // Use a snapshot to find the panel anchor by accessible name (a link's
    // accessible name includes the card title + tag).
    const sessionSnap = (await abCmd(['snapshot', '-i'])).stdout;
    const hasLinkInSnapshot = /link "Smoke Bundle Card/.test(sessionSnap);
    const linkHref = hasLinkInSnapshot ? (await abCmd(['get', 'attr', 'a[href^="/s/"]', 'href'], { allowFailure: true })).stdout.trim() : '';
    const hasAnchor = hasLinkInSnapshot && linkHref.includes(expectedHref);
    assert(hasLinkInSnapshot, 'panel renders a link element for the card');
    assert(hasAnchor, `link href is ${expectedHref} (got ${JSON.stringify(linkHref)})`);

    if (!hasLinkInSnapshot) {
      log('session snapshot excerpt:');
      console.log(sessionSnap.slice(0, 4000));
    }

    // ============================================================
    section('Open the card on mobile → bundle served from /s/<slug>/');
    // ============================================================
    if (hasAnchor) {
      const desktopTarget = (await abCmd(['get', 'attr', 'a[href^="/s/"]', 'target'])).stdout.trim();
      assert(desktopTarget === '_blank', 'desktop opens the report in a new tab');
      await abCmd(['press', 'Escape']);
      await abCmd(['set', 'viewport', '390', '844']);
      await abCmd(['click', 'button[aria-label="Session actions"]']);
      await abCmd(['wait', '[role="dialog"] a[href^="/s/"]']);
      await abCmd(['find', 'role', 'link', 'click', '--name', 'Smoke Bundle Card']);
      await abCmd(['wait', '2000']);
      const url = (await abCmd(['get', 'url'])).stdout.trim();
      assert(url.endsWith(expectedHref), `URL is ${expectedHref} (got ${url})`);
      const body = (await abCmd(['get', 'text', 'body'])).stdout;
      assert(body.includes('STATIC-HOST-SMOKE-OK'), 'bundle index.html body rendered (SW pass-through ok)');

      // SW pass-through: directly check the response headers from the page context.
      const headersJson = (
        await abCmd([
          'eval',
          `fetch('${expectedHref}', {cache: 'no-store'}).then(r => JSON.stringify({status: r.status, cc: r.headers.get('cache-control'), ct: r.headers.get('content-type')}))`,
        ])
      ).stdout;
      let parsedHeaders;
      try {
        // agent-browser eval echoes the JS return value as a JSON-quoted string;
        // strip the outer quoting and parse.
        const trimmed = headersJson.trim();
        const unquoted = trimmed.startsWith('"') ? JSON.parse(trimmed) : trimmed;
        parsedHeaders = JSON.parse(unquoted);
      } catch {
        parsedHeaders = null;
      }
      assert(parsedHeaders && parsedHeaders.status === 200, `fetch /s/<slug>/ from page context -> 200 (got ${JSON.stringify(parsedHeaders)})`);
      assert(parsedHeaders && /no-cache/i.test(parsedHeaders.cc || ''), 'response cache-control from server (no-cache) — proves SW did not synthesize an SPA-shell response');

      // ========================================================
      section('Browser-back returns to the session view');
      // ========================================================
      await abCmd(['back']);
      await abCmd(['wait', '3000']);
      const backUrl = (await abCmd(['get', 'url'])).stdout.trim();
      assert(!backUrl.endsWith(expectedHref), `back navigation left the bundle (now ${backUrl})`);
      const backSnap = (await abCmd(['snapshot', '-i'])).stdout;
      assert(backUrl.includes(`/sessions/${sessionId}`) && /Message|Smoke Bundle Card/.test(backSnap), 'Back restores the same session or its Session pane');
    } else {
      log('skipping click/back/SW checks because anchor was not found');
    }

    await abCmd(['close'], { allowFailure: true });
  } catch (error) {
    console.error('[pwa-smoke] FAILED:', error);
    failures++;
    try {
      await abCmd(['close'], { allowFailure: true });
    } catch {
      /* ignore */
    }
  } finally {
    await stopPimote(child).catch(() => {});
    log('pimote log path:', logPath);
    if (failures === 0) {
      await rm(sandboxHome, { recursive: true, force: true }).catch(() => {});
    } else {
      log(`sandbox preserved for inspection: ${sandboxHome}`);
    }
  }

  console.log(`\n[pwa-smoke] complete: ${failures === 0 ? 'PASS' : `${failures} FAIL`}`);
  process.exit(failures === 0 ? 0 : 1);
}

try {
  await main();
} catch (/** @type {unknown} */ error) {
  console.error('[pwa-smoke] uncaught', error);
  process.exit(1);
}
