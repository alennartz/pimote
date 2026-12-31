#!/usr/bin/env node
// End-to-end smoke for the conversation-ownership redesign.
//
// Boots a real pimote server with a fabricated conversation and a tiny global pi
// extension. Two WsProbe clients cover observer fan-out, archive/reopen,
// dialog dismissal, live bash output, voice-holder transfer, and conflict
// detection. Two agent-browser sessions cover the real PWA open/send surface
// and stale localStorage restore handling.
//
// Optional environment variables:
//   SO_SHOTS=/tmp/dir  keep browser screenshots outside the disposable sandbox

import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { WebSocketServer } from 'ws';
import { tmpdir } from 'node:os';
import { join, resolve as pathResolve } from 'node:path';

import { makeReporter } from '../lib/report.mjs';
import { freePort, gitInit, seedSession, startPimote, stopPimote, waitForListening } from '../lib/sandbox.mjs';
import { WsProbe } from '../lib/ws-probe.mjs';
import { makeBrowserHelpers, revealHomeConversation } from '../lib/browser.mjs';

const REAL_AGENT_DIR = join(process.env.HOME ?? '', '.pi', 'agent');
const { assert, soft, section, log, stats, softFailures } = makeReporter('conversation-observers');

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(fact, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fact()) {
      return true;
    }
    await sleep(intervalMs);
  }
  return false;
}

function allEvents(probe, type) {
  return probe.events.filter((entry) => !type || entry.event.type === type).map((entry) => entry.event);
}

function flattenedEventText(probe) {
  return JSON.stringify(probe.events.map((entry) => entry.event));
}

function pendingUiRequest(probe, conversationId) {
  return allEvents(probe, 'extension_ui_request').find((event) => event.conversationId === conversationId && event.method === 'confirm');
}

function makeDialogExtension() {
  // pi discovers global .js extensions beneath PI_CODING_AGENT_DIR/extensions.
  // A user_bash hook keeps this test deterministic and does not involve an LLM.
  return `export default function (pi) {
  pi.on('user_bash', async (event, ctx) => {
    if (event.command !== '__conversation_ownership_dialog__') return undefined;
    const confirmed = await ctx.ui.confirm('Observer dialog', 'Answer this prompt from one observer');
    return { result: { output: confirmed ? 'confirmed' : 'cancelled', exitCode: 0, cancelled: false, truncated: false } };
  });
}
`;
}

async function openConversation(probe, conversationId, workspacePath) {
  return probe.send({ type: 'open_conversation', conversationId, workspacePath });
}

async function snapshotBrowserRefs(browser) {
  const result = await browser(['snapshot', '-i']);
  return result.stdout ?? '';
}

function firstRefFor(snapshot, pattern) {
  const line = snapshot.split('\n').find((row) => pattern.test(row));
  const ref = line?.match(/\[ref=(e\d+)\]/i)?.[1];
  return ref ? `@${ref}` : null;
}

async function main() {
  console.log('[conversation-observers] conversation-ownership manual smoke');
  const sandboxHome = await mkdtemp(join(tmpdir(), 'conversation-observers-smoke-'));
  const configDir = join(sandboxHome, '.config', 'pimote');
  const agentDir = join(sandboxHome, 'agent');
  const workspaceDir = join(sandboxHome, 'project');
  await mkdir(configDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await gitInit(workspaceDir, 'main');

  // Copy the host's model catalog when any provider carries a model. The
  // conversation is seeded, so no LLM call is required — but pi's prompt preflight
  // (steer queue) and voice extension loading need a configured model.
  let modelAvailable;
  let defaultProvider;
  let defaultModel;
  try {
    const modelsPath = join(REAL_AGENT_DIR, 'models.json');
    const models = JSON.parse(await readFile(modelsPath, 'utf8'));
    const providerEntry = Object.entries(models.providers ?? {}).find(([, p]) => (p.models?.length ?? 0) > 0);
    modelAvailable = Boolean(providerEntry);
    if (providerEntry) {
      defaultProvider = providerEntry[0];
      defaultModel = providerEntry[1].models[0]?.id;
    }
    if (modelAvailable) {
      await copyFile(modelsPath, join(agentDir, 'models.json'));
    }
  } catch {
    modelAvailable = false;
  }

  // Run-dependent checks (queueing under an in-flight run, replay past a
  // settled turn) need a reachable model endpoint, not just a configured one.
  let modelReachable = false;
  if (modelAvailable) {
    try {
      const catalog = JSON.parse(await readFile(join(REAL_AGENT_DIR, 'models.json'), 'utf8'));
      const endpoint = new URL(catalog.providers?.[defaultProvider]?.baseUrl ?? '');
      modelReachable = await new Promise((resolve) => {
        const socket = createConnection({
          host: endpoint.hostname,
          port: Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80)),
          timeout: 1500,
        });
        socket.on('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.on('error', () => resolve(false));
        socket.on('timeout', () => {
          socket.destroy();
          resolve(false);
        });
      });
    } catch {
      modelReachable = false;
    }
  }

  const extensionDir = join(agentDir, 'extensions');
  await mkdir(extensionDir, { recursive: true });
  await writeFile(join(extensionDir, 'conversation-ownership-dialog.js'), makeDialogExtension());

  const conversationId = await seedSession(join(agentDir, 'sessions'), workspaceDir, 'Seed observer prompt', 'Seed observer answer');
  const port = await freePort();
  const speechmuxPort = await freePort();
  let speechmuxServer;
  const configPath = join(configDir, 'config.json');
  const config = {
    roots: [workspaceDir],
    port,
    bufferSize: 100,
    updateCheck: false,
  };
  if (modelAvailable) {
    config.defaultProvider = defaultProvider;
    config.defaultModel = defaultModel;
  }
  if (modelAvailable) {
    config.voice = { speechmuxSignalUrl: `ws://127.0.0.1:${speechmuxPort}/signal`, speechmuxLlmWsUrl: `ws://127.0.0.1:${speechmuxPort}/llm` };
  }
  await writeFile(configPath, JSON.stringify(config, null, 2));
  const logPath = join(sandboxHome, 'pimote.log');
  const shotsDir = process.env.SO_SHOTS ? pathResolve(process.env.SO_SHOTS) : sandboxHome;
  await mkdir(shotsDir, { recursive: true });

  log('sandbox HOME =', sandboxHome);
  log('workspace    =', workspaceDir);
  log('conversation      =', conversationId);
  log('port         =', port);
  log('voice        =', modelAvailable ? 'configured' : 'environment-bounded (no local model catalog)');
  log('model endpoint =', modelReachable ? 'reachable' : 'unreachable (run-dependent checks soften)');

  let child;
  let external;
  let first;
  let second;
  let late;
  const browserToken = randomUUID().slice(0, 8);
  const browserA = makeBrowserHelpers({ session: `conversation-ownership-a-${process.pid}-${browserToken}`, log });
  const browserB = makeBrowserHelpers({ session: `conversation-ownership-b-${process.pid}-${browserToken}`, log });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    if (modelAvailable) {
      speechmuxServer = new WebSocketServer({ host: '127.0.0.1', port: speechmuxPort });
      speechmuxServer.on('connection', (socket) => socket.on('message', () => {}));
      await new Promise((resolve, reject) => {
        speechmuxServer.once('listening', resolve);
        speechmuxServer.once('error', reject);
      });
    }
    child = startPimote({ port, sandboxHome, agentDir, configPath, logPath });
    await waitForListening(child, port, logPath);

    first = new WsProbe(port, `ownership-first-${randomUUID().slice(0, 8)}`);
    second = new WsProbe(port, `ownership-second-${randomUUID().slice(0, 8)}`);
    await first.open();
    await second.open();

    section('Shared observers: open, replay, sends, and disconnect');
    const firstOpen = await openConversation(first, conversationId, workspaceDir);
    const secondOpen = await openConversation(second, conversationId, workspaceDir);
    assert(firstOpen.success === true && secondOpen.success === true, 'two observers open the same live conversation');
    assert(
      flattenedEventText(first).includes('Seed observer answer') && flattenedEventText(second).includes('Seed observer answer'),
      'both observers receive the seeded transcript replay',
    );

    const sendA = await first.send({ type: 'steer', conversationId, message: 'observer A queued send' });
    const sendB = await second.send({ type: 'steer', conversationId, message: 'observer B queued send' });
    assert(sendA.success === true && sendB.success === true, 'either observer can submit a send');
    await sleep(200);
    const queueSnapshots = [...allEvents(first, 'queue_update'), ...allEvents(second, 'queue_update')];
    const latestQueue = queueSnapshots.at(-1);
    const queueOrderOk = Boolean(
      latestQueue?.steering?.includes('observer A queued send') &&
      latestQueue?.steering?.includes('observer B queued send') &&
      latestQueue.steering.indexOf('observer A queued send') < latestQueue.steering.indexOf('observer B queued send'),
    );
    if (!queueOrderOk) {
      log('queue snapshots:', JSON.stringify(queueSnapshots));
    }
    // Holding both steers in one queue needs A's send to start a live run;
    // without a reachable endpoint the run dies (or hangs) before B's steer.
    if (modelReachable) {
      assert(queueOrderOk, 'observer sends enter one queue in arrival order');
    } else {
      soft(queueOrderOk, 'observer sends enter one queue in arrival order', 'no reachable model endpoint — the first steer cannot hold a run open');
    }

    second.close();
    const remainingSend = await first.send({ type: 'steer', conversationId, message: 'observer A after B disconnects' });
    assert(remainingSend.success === true, 'disconnecting one observer leaves the other attached');

    section('Live bash output and late observer replay');
    const beforeBash = first.events.length;
    const bashPromise = first.send({ type: 'bash', conversationId, command: String.raw`printf 'observer-live-output\n'; sleep 0.5` });
    await sleep(180);
    const bashResponse = await bashPromise;
    assert(bashResponse.success === true, 'native bash command completes successfully');
    const liveUpdates = first.events
      .slice(beforeBash)
      .map((entry) => entry.event)
      .filter((event) => event.type === 'bash_execution_update');
    assert(liveUpdates.length > 0, 'the connected observer receives live bash deltas');
    assert(
      liveUpdates.every((event) => !('cursor' in event)),
      'live bash deltas omit replay cursors',
    );
    late = new WsProbe(port, `ownership-late-${randomUUID().slice(0, 8)}`);
    await late.open();
    const lateOpen = await openConversation(late, conversationId, workspaceDir);
    assert(lateOpen.success === true, 'a late observer opens after bash completion');
    const lateUpdates = allEvents(late, 'bash_execution_update');
    assert(lateUpdates.length === 0, 'late observer does not receive pre-join live bash deltas');
    if (!flattenedEventText(late).includes('observer-live-output')) {
      log('late observer events after bash:', JSON.stringify(late.events.slice(-12).map((entry) => entry.event)));
    }
    // Replaying past the in-flight turn needs the model endpoint: an
    // unreachable endpoint leaves a hung run as the replay leaf.
    if (modelReachable) {
      assert(flattenedEventText(late).includes('observer-live-output'), 'late observer receives the final bash result through replay');
    } else {
      soft(
        flattenedEventText(late).includes('observer-live-output'),
        'late observer receives the final bash result through replay',
        'no reachable model endpoint — a hung run stays the replay leaf',
      );
    }

    section('Extension dialog: broadcast and first answer wins');
    const dialogPromise = first.send({ type: 'bash', conversationId, command: '__conversation_ownership_dialog__' });
    const dialogReady = await waitFor(() => Boolean(pendingUiRequest(first, conversationId) && pendingUiRequest(late, conversationId)), 10_000);
    assert(dialogReady, 'the extension dialog request reaches both observers');
    const request = pendingUiRequest(first, conversationId) ?? pendingUiRequest(late, conversationId);
    if (request) {
      const firstResponse = await first.send({ type: 'extension_ui_response', conversationId, requestId: request.requestId, confirmed: true });
      const resolved = await waitFor(() => allEvents(late, 'extension_ui_resolved').some((event) => event.requestId === request.requestId), 5000);
      assert(firstResponse.success === true, 'first observer answer is accepted');
      assert(resolved, 'other observers receive matching extension_ui_resolved dismissal');
      assert(!allEvents(first, 'extension_ui_resolved').some((event) => event.requestId === request.requestId), 'answering observer does not receive its own dismissal');
      const beforeLateResolution = allEvents(late, 'extension_ui_resolved').filter((event) => event.requestId === request.requestId).length;
      const secondResponse = await late.send({ type: 'extension_ui_response', conversationId, requestId: request.requestId, confirmed: false });
      await sleep(300);
      const afterLateResolution = allEvents(late, 'extension_ui_resolved').filter((event) => event.requestId === request.requestId).length;
      assert(secondResponse.success === true && afterLateResolution === beforeLateResolution, 'a later answer is ignored without a second dismissal');
    }
    const dialogResult = await dialogPromise;
    assert(dialogResult.success === true, 'the extension bash request settles after the first dialog answer');

    section('Archive fan-out, unarchive, and explicit soft open');
    const archiveResponse = await first.send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: workspaceDir, archived: true });
    const archivedClosed = await waitFor(
      () => [first, late].every((probe) => allEvents(probe, 'conversation_closed').some((event) => event.conversationId === conversationId && event.reason === 'archived')),
      8000,
    );
    assert(archiveResponse.success === true, 'archive succeeds for the shared conversation');
    assert(archivedClosed, 'archive closes every connected observer with reason archived');
    await sleep(400);
    const archiveNotices = [first, late].map((probe) => allEvents(probe, 'conversation_archived').filter((event) => event.conversationId === conversationId));
    if (!archiveNotices.every((events) => events.some((event) => event.archived === true))) {
      log('archive notices:', JSON.stringify(archiveNotices));
      log('late observer tail at archive:', JSON.stringify(late.events.slice(-10).map((entry) => entry.event)));
    }
    assert(
      archiveNotices.every((events) => events.some((event) => event.archived === true)),
      'archive notification reaches every observer',
    );

    const unarchiveResponse = await first.send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: workspaceDir, archived: false });
    assert(unarchiveResponse.success === true, 'unarchive clears the archived flag');
    const beforeSoftOpen = first.events.length;
    await sleep(300);
    assert(
      !first.events.slice(beforeSoftOpen).some((entry) => ['conversation_restore', 'conversation_opened'].includes(entry.event.type)),
      'unarchive does not reopen the conversation automatically',
    );
    const softOpen = await openConversation(first, conversationId, workspaceDir);
    assert(softOpen.success === true, 'an explicit soft open reattaches after unarchive');

    section('Archived restore rejection and stale localStorage boot');
    // Archive again, then issue an open from a fresh probe. This is the wire
    // path used by a stale browser restore set.
    await first.send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: workspaceDir, archived: true });
    const stale = new WsProbe(port, `ownership-stale-${randomUUID().slice(0, 8)}`);
    await stale.open();
    const staleOpen = await openConversation(stale, conversationId, workspaceDir);
    assert(staleOpen.success === false && staleOpen.error === 'conversation_archived', 'an archived open rejects with conversation_archived');
    stale.close();

    // Open through primary history so the next archive can leave a stale restore entry.
    await first.send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: workspaceDir, archived: false });
    await browserA.browser(['open', baseUrl]);
    await browserA.wait(2500);
    await browserA.installSocketProbe();
    const rowA = await revealHomeConversation(browserA.browser, workspaceDir, 'Seed observer prompt');
    log('browser A dashboard snapshot:', (await snapshotBrowserRefs(browserA.browser)).slice(0, 1800));
    await browserA.browser(['click', rowA]);
    const browserAReady = await waitFor(() => browserA.evalBrowser(`Boolean(document.querySelector('textarea[aria-label="Message"]'))`), 10_000, 250);
    log('browser A open sends:', JSON.stringify(await browserA.sentLog("m.type === 'open_conversation'")));
    if (!browserAReady) {
      log('browser A page errors:', (await browserA.browser(['errors'], { allowFailure: true })).stdout.trim());
      log('browser A console:', await browserA.pageConsole(8));
    }
    log('browser A URL:', (await browserA.browser(['get', 'url'])).stdout.trim());
    await browserA.wait(300);
    const snapA = await snapshotBrowserRefs(browserA.browser);
    log('browser A snapshot:', snapA.slice(0, 1800));
    if (!browserAReady) {
      log('browser A body:', String(await browserA.evalBrowser('document.body.innerText')).slice(0, 1200));
    }
    const composerRef = firstRefFor(snapA, /textbox "Message"/);
    assert(Boolean(composerRef), 'agent-browser snapshot exposes the conversation composer');
    if (composerRef) {
      await browserA.browser(['fill', composerRef, 'browser observer prompt']);
      const afterFill = await browserA.evalBrowser(`document.querySelector('textarea[aria-label="Message"]')?.value ?? ''`);
      assert(afterFill === 'browser observer prompt', 'browser observer can fill the shared composer');
    }
    const noOwnershipUi = await browserA.evalBrowser(`!document.body.innerText.match(/Take Over|conversation owned|remote owner/i)`);
    assert(noOwnershipUi === true, 'PWA has no ownership or takeover UI');

    // A second browser observes the same conversation before the archive.
    await sleep(200);
    await browserB.browser(['open', baseUrl]);
    await browserB.wait(2500);
    await browserB.installSocketProbe();
    const rowB = await revealHomeConversation(browserB.browser, workspaceDir, 'Seed observer prompt');
    log('browser B dashboard snapshot:', (await snapshotBrowserRefs(browserB.browser)).slice(0, 1800));
    await browserB.browser(['click', rowB]);
    const browserBReady = await waitFor(() => browserB.evalBrowser(`Boolean(document.querySelector('textarea[aria-label="Message"]'))`), 10_000, 250);
    log('browser B open sends:', JSON.stringify(await browserB.sentLog("m.type === 'open_conversation'")));
    if (!browserBReady) {
      log('browser B page errors:', (await browserB.browser(['errors'], { allowFailure: true })).stdout.trim());
      log('browser B console:', await browserB.pageConsole(8));
    }
    log('browser B URL:', (await browserB.browser(['get', 'url'])).stdout.trim());
    await browserB.wait(300);
    const snapB = await snapshotBrowserRefs(browserB.browser);
    log('browser B snapshot:', snapB.slice(0, 1800));
    if (!browserBReady) {
      log('browser B body:', String(await browserB.evalBrowser('document.body.innerText')).slice(0, 1200));
    }
    const browserBComposer = firstRefFor(snapB, /textbox "Message"/);
    assert(Boolean(browserBComposer), 'second browser observer reaches the conversation surface');
    if (browserBComposer) {
      await browserB.browser(['fill', browserBComposer, 'browser B prompt']);
      await browserB.browser(['press', 'Enter']);
    }
    await sleep(500);
    await first.send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: workspaceDir, archived: true });
    await browserA.evalBrowser(
      `localStorage.setItem('pimote:activeConversations', JSON.stringify([{conversationId:${JSON.stringify(conversationId)}, workspacePath:${JSON.stringify(workspaceDir)}}])); true`,
    );
    await browserA.browser(['open', baseUrl]);
    await sleep(1500);
    const restoreEntry = await browserA.evalBrowser(`localStorage.getItem('pimote:activeConversations')`);
    assert(!String(restoreEntry ?? '').includes(conversationId), 'stale archived conversation is removed from localStorage after boot rejection');

    section('Voice call holder and forced transfer');
    if (!modelAvailable) {
      soft(false, 'voice holder checks environment-bounded because the sandbox has no local model catalog');
    } else {
      // Unarchive and open one observer for the voice seam.
      await first.send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: workspaceDir, archived: false });
      const voiceOpen = await openConversation(first, conversationId, workspaceDir);
      assert(voiceOpen.success === true, 'voice holder conversation reopens after explicit unarchive');
      const bindA = await first.send({ type: 'call_bind', conversationId, force: false });
      const bindB = await late.send({ type: 'call_bind', conversationId, force: false });
      assert(bindA.success === true, 'first caller becomes the conversation call holder');
      assert(bindB.success === false && bindB.error === 'call_bind_failed_owned', 'second caller is rejected while the call is active');
      const firstClosedBeforeTransfer = allEvents(first, 'conversation_closed').filter((event) => event.conversationId === conversationId).length;
      const forced = await late.send({ type: 'call_bind', conversationId, force: true });
      const displaced = await waitFor(() => allEvents(first, 'call_ended').some((event) => event.conversationId === conversationId && event.reason === 'displaced'), 5000);
      assert(forced.success === true && displaced, 'forced transfer moves the holder and notifies only the old caller');
      const firstClosedAfterTransfer = allEvents(first, 'conversation_closed').filter((event) => event.conversationId === conversationId).length;
      assert(firstClosedBeforeTransfer === firstClosedAfterTransfer, 'voice transfer does not close the conversation');
      await late.send({ type: 'call_end', conversationId });
    }

    section('External pi conflict and ownership vocabulary removal');
    // The detector keys off cwd + a pi-coding-agent token. This child is not a
    // descendant of the pimote server, so it models an external process.
    external = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', 'pi-coding-agent'], { cwd: workspaceDir, stdio: 'ignore' });
    await sleep(250);
    await first.send({ type: 'close_conversation', conversationId });
    await first.send({ type: 'archive_conversation', conversationIds: [conversationId], workspacePath: workspaceDir, archived: false });
    const conflictOpen = await openConversation(first, conversationId, workspaceDir);
    const conflict = await waitFor(() => allEvents(first, 'conversation_conflict').some((event) => event.conversationId === conversationId), 5000);
    assert(conflictOpen.success === true && conflict, 'an external pi process produces conversation_conflict on open');
    const conflictEvent = allEvents(first, 'conversation_conflict').find((event) => event.conversationId === conversationId);
    assert(conflictEvent && !('remoteConversations' in conflictEvent), 'conversation_conflict has no remote-conversation ownership records');

    await browserA.browser(['screenshot', join(shotsDir, 'conversation-ownership.png')]).catch(() => {});
    console.log(`[conversation-observers] screenshot: ${join(shotsDir, 'conversation-ownership.png')}`);
  } finally {
    try {
      external?.kill('SIGTERM');
    } catch {
      // already gone
    }
    first?.close();
    second?.close();
    late?.close();
    await browserA.browser(['close'], { allowFailure: true }).catch(() => {});
    await browserB.browser(['close'], { allowFailure: true }).catch(() => {});
    await stopPimote(child);
    if (speechmuxServer) {
      await new Promise((resolve) => {
        speechmuxServer.close(() => resolve());
      });
    }
  }

  console.log(
    `[conversation-observers] ${stats.failures === 0 ? 'all hard assertions passed' : `${stats.failures} hard assertion(s) failed`}; ${softFailuresCount()} environment-bounded`,
  );
  process.exitCode = stats.failures > 0 ? 1 : 0;
}

function softFailuresCount() {
  return softFailures.length;
}

try {
  await main();
} catch (/** @type {unknown} */ error) {
  console.error('[conversation-observers] unexpected failure:', error);
  process.exitCode = 1;
}
