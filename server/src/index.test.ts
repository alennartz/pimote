import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import type * as Fs from 'node:fs';
import type * as WorkspaceRegistryModule from './workspace-registry.js';
import type * as UserProfilesModule from './user-profiles.js';
import type * as ExtensionHostModule from './pimote-extensions/index.js';
import type * as ServerModule from './server.js';
import { agentConversationId } from './agents/id.js';
import type * as ConversationManagerModule from './conversation-manager.js';
import type { PimoteResponse, PimoteCommand } from '../../shared/dist/index.js';
import { HARNESS_DEFAULT_MODEL_ID } from '../../shared/dist/index.js';
import { WebSocket } from 'ws';
import { serverId } from './federation/config.js';
import { ExternalConversations } from './external-conversations.js';
import { createExternalConversationManagement } from './external-conversation-management.js';

const testStateDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'pimote-index-state-'));
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(root, 'tasks', 'records'), { recursive: true });
  return root;
});

const publicId = (id: string) => `${serverId(testStateDir)}~${id}`;

vi.mock('./paths.js', async (importOriginal) => ({ ...(await importOriginal()), PIMOTE_STATE_DIR: testStateDir }));

afterAll(async () => {
  await rm(testStateDir, { recursive: true, force: true });
});

const mocks = vi.hoisted(() => {
  const config = { roots: ['/workspace'], managerRoot: '/srv/manager-home', idleTimeout: 60_000, bufferSize: 10, port: 3000, vapidPublicKey: 'public', vapidPrivateKey: 'private' };
  const conversationRecords = {
    listConversationRecords: vi.fn(async () => [{ id: 'conversation-1' }]),
    resolveConversationPath: vi.fn(async () => undefined),
  };
  // Default sparse tree: one discovered repository below the configured root.
  const scanWorkspaceModel = vi.fn(async () => ({
    roots: [
      {
        kind: 'workspace',
        path: '/workspace/project',
        via: 'scan',
        entry: { path: '/workspace/project', name: 'project', nature: 'code' },
        children: [],
      },
    ],
  }));
  const conversationManager = {
    startIdleCheck: vi.fn(),
    dispose: vi.fn(async () => undefined),
    getModelRuntime: vi.fn(() => ({ getAvailableSnapshot: () => [{ provider: 'local', id: 'm1', name: 'Model One' }] })),
    getAllConversations: vi.fn(() => []),
    getConversation: vi.fn(() => undefined),
    getAgent: vi.fn(),
    agentFolder: vi.fn(),
    agentActivity: { listLiveConversations: () => [], get: () => undefined },
    getLastKnownGitBranch: vi.fn(() => null),
    closeConversation: vi.fn(async () => undefined),
    openConversation: vi.fn(async () => 'conversation-new'),
    withConversationOperation: vi.fn(async <T>(_conversationId: string, operation: () => Promise<T>): Promise<T> => operation()),
  };
  const conversationMetadataStore = {
    initialize: vi.fn(async () => undefined),
    getArchivedLookup: vi.fn(() => new Map<string, boolean>()),
    isArchived: vi.fn(() => false),
    setArchived: vi.fn(async () => undefined),
  };
  const workspaceList = vi.fn(async () => []);
  const workspaceRegistry = {
    onChange: vi.fn(),
    list: workspaceList,
    listLazy: vi.fn(async (...args: Array<unknown>) => workspaceList(...args)),
    readHistoryWorkspace: vi.fn(async () => ({ kind: 'none' as const })),
    requestStatusRefresh: vi.fn(async () => undefined),
    disbandHub: vi.fn(async (_hubPath: string) => ({ removedWorktreePaths: [] as Array<string> })),
  };
  const server = {
    clientRegistry: new Map(),
    start: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  const conversationManagerCreate = vi.fn(
    async (_config: unknown, _pushNotificationService: unknown, _options: { managerExtensionFactory?: (pi: unknown) => void; askManagerFactory?: (pi: unknown) => void }) =>
      conversationManager,
  );
  const realpath = vi.fn(async (path: string) => path);
  const mkdir = vi.fn(async () => undefined);
  const seedManagerRoot = vi.fn(async () => undefined);
  const staticHostRegistry = {};
  const staticHostFactory = (() => undefined) as any;
  const downloadManager = {};
  const downloadFactory = (() => undefined) as any;
  const updateChecker = { getStatus: vi.fn(async () => null) };
  const userProfiles = {
    summaries: () => [],
    dependencyIds: () => new Set<string>(),
    load: vi.fn(async () => undefined),
    gc: vi.fn(async () => undefined),
    dropAllViews: vi.fn(async () => undefined),
    unlinkAll: vi.fn(async (_conversationId: string): Promise<Array<string>> => []),
    resumeArchived: vi.fn(async (): Promise<Array<string>> => []),
  };
  const UserProfiles = vi.fn(function () {
    return userProfiles;
  });
  return {
    config,
    conversationRecords,
    scanWorkspaceModel,
    conversationManager,
    conversationMetadataStore,
    workspaceRegistry,
    server,
    conversationManagerCreate,
    realpath,
    mkdir,
    seedManagerRoot,
    staticHostRegistry,
    staticHostFactory,
    downloadManager,
    downloadFactory,
    updateChecker,
    userProfiles,
    UserProfiles,
    getVersion: vi.fn(async () => '0.11.0'),
    createUpdateChecker: vi.fn(() => updateChecker),
    fetchLatestVersionFromNpm: vi.fn(async () => '0.11.0'),
    loadConfig: vi.fn(async () => config),
    ensureVapidKeys: vi.fn(async (nextConfig) => nextConfig),
    migratePushSubscriptionStore: vi.fn(async () => undefined),
    gcStaticHostStore: vi.fn(async () => undefined),
    createStaticHostExtension: vi.fn(() => staticHostFactory),
    bootstrapFileDownloads: vi.fn(async () => ({ manager: downloadManager, extensionFactory: downloadFactory })),
    extensionDirectory: undefined as string | undefined,
    createServer: vi.fn(async (..._args: Parameters<typeof ServerModule.createServer>) => server),
  };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  loadConfig: mocks.loadConfig,
  ensureVapidKeys: mocks.ensureVapidKeys,
}));
vi.mock('./server.js', () => ({ createServer: mocks.createServer }));
vi.mock('./pimote-extensions/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ExtensionHostModule>();
  return {
    ...actual,
    createPimoteExtensionHost: (options: ExtensionHostModule.PimoteExtensionHostOptions) =>
      actual.createPimoteExtensionHost(mocks.extensionDirectory ? { ...options, extensionDirectory: mocks.extensionDirectory, packageManager: undefined } : options),
  };
});
vi.mock('./user-profiles.js', async (importOriginal) => ({ ...(await importOriginal<typeof UserProfilesModule>()), UserProfiles: mocks.UserProfiles }));
vi.mock('./conversation-records.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ConversationRecords: vi.fn(function () {
    return mocks.conversationRecords;
  }),
}));
vi.mock('./workspace-model/index.js', async (importOriginal) => ({ ...(await importOriginal()), scanWorkspaceModel: mocks.scanWorkspaceModel }));
vi.mock('node:fs/promises', async (importOriginal) => ({ ...(await importOriginal()), realpath: mocks.realpath, mkdir: mocks.mkdir }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof Fs>()),
  watch: vi.fn(() => ({ close: vi.fn() })),
}));
vi.mock('./manager/index.js', async (importOriginal) => ({ ...(await importOriginal()), seedManagerRoot: mocks.seedManagerRoot }));
vi.mock('./conversation-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ConversationManagerModule>()),
  PimoteConversationManager: {
    create: mocks.conversationManagerCreate,
  },
  runSlotLifecycle: async <T>(_slot: unknown, _kind: unknown, operation: () => Promise<T>): Promise<T> => operation(),
  isNestedSlotLifecycle: () => false,
}));
vi.mock('./workspace-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceRegistryModule>();
  return {
    ...actual,
    WorkspaceRegistry: vi.fn(function () {
      return mocks.workspaceRegistry;
    }),
  };
});
vi.mock('./push-notification.js', () => ({
  PushNotificationService: vi.fn(function () {
    return { initialize: vi.fn(async () => undefined) };
  }),
}));
vi.mock('./push-infrastructure.js', () => ({
  FilePushSubscriptionStore: vi.fn(function () {
    return {};
  }),
  WebPushSender: vi.fn(function () {
    return {};
  }),
  migratePushSubscriptionStore: mocks.migratePushSubscriptionStore,
}));
vi.mock('./conversation-metadata.js', () => ({
  FileConversationMetadataStore: vi.fn(function () {
    return mocks.conversationMetadataStore;
  }),
}));
vi.mock('./voice-orchestrator-boot.js', () => ({ buildVoiceOrchestrator: vi.fn(() => null), isVoiceConfigured: vi.fn(() => false) }));
vi.mock('./static-host/index.js', () => ({
  InMemoryStaticHostRegistry: vi.fn(function () {
    return mocks.staticHostRegistry;
  }),
  FileStaticHostStore: vi.fn(function () {
    return {};
  }),
  gcStaticHostStore: mocks.gcStaticHostStore,
  createStaticHostExtension: mocks.createStaticHostExtension,
}));
vi.mock('./file-download/bootstrap.js', () => ({ bootstrapFileDownloads: mocks.bootstrapFileDownloads }));
vi.mock('./version.js', () => ({ getVersion: mocks.getVersion }));
vi.mock('./update-check.js', () => ({
  createUpdateChecker: mocks.createUpdateChecker,
  fetchLatestVersionFromNpm: mocks.fetchLatestVersionFromNpm,
}));

import { main } from './index.js';
import { PimoteConversationManager } from './conversation-manager.js';
import { RepoIndex } from './repo-index.js';
import { CaddyAdminClient, FileAppGatewayStore, FileAppStore } from './apps/index.js';
import { PIMOTE_CONFIG_PATH, PIMOTE_STATE_DIR } from './paths.js';
import type { ConversationChangeRecorder } from './conversation-change-history/recorder.js';
import type { AppStoreFile, CaddyGatewayConfig, CaddyHttpServerConfig } from './apps/index.js';
import type { WsServerDependencies } from './ws-handler.js';

function resetMocks(): void {
  vi.spyOn(FileAppGatewayStore.prototype, 'read').mockResolvedValue([]);
  vi.spyOn(FileAppGatewayStore.prototype, 'write').mockResolvedValue(undefined);
  mocks.config.updateCheck = undefined;
  mocks.extensionDirectory = join(testStateDir, 'empty-extensions');
  mocks.conversationManager.getModelRuntime.mockReset();
  mocks.conversationRecords.listConversationRecords.mockReset().mockResolvedValue([{ id: 'conversation-1' }]);
  mocks.conversationRecords.resolveConversationPath.mockReset().mockResolvedValue(undefined);
  mocks.scanWorkspaceModel.mockReset().mockImplementation(async () => ({
    roots: [
      {
        kind: 'workspace',
        path: '/workspace/project',
        via: 'scan',
        entry: { path: '/workspace/project', name: 'project', nature: 'code' },
        children: [],
      },
    ],
  }));
  mocks.conversationManager.getAgent.mockReset();
  mocks.conversationManager.startIdleCheck.mockReset();
  mocks.conversationManager.getAllConversations.mockReset().mockReturnValue([]);
  mocks.conversationManager.getConversation.mockReset().mockReturnValue(undefined);
  mocks.conversationManager.closeConversation.mockReset().mockResolvedValue(undefined);
  mocks.conversationManager.openConversation.mockReset().mockResolvedValue('conversation-new');
  mocks.conversationMetadataStore.getArchivedLookup.mockReset().mockReturnValue(new Map<string, boolean>());
  mocks.conversationMetadataStore.isArchived.mockReset().mockReturnValue(false);
  mocks.conversationMetadataStore.setArchived.mockReset().mockResolvedValue(undefined);
  mocks.workspaceRegistry.list.mockReset().mockResolvedValue([]);
  mocks.workspaceRegistry.requestStatusRefresh.mockReset().mockResolvedValue(undefined);
  mocks.workspaceRegistry.disbandHub.mockReset().mockResolvedValue({ removedWorktreePaths: [] });
  mocks.conversationManagerCreate.mockReset().mockResolvedValue(mocks.conversationManager);
  mocks.realpath.mockReset().mockImplementation(async (path: string) => path);
  mocks.mkdir.mockReset().mockResolvedValue(undefined);
  mocks.seedManagerRoot.mockReset().mockResolvedValue(undefined);
  mocks.server.clientRegistry.clear();
  mocks.server.start.mockReset().mockResolvedValue(undefined);
  mocks.bootstrapFileDownloads.mockReset().mockResolvedValue({ manager: mocks.downloadManager, extensionFactory: mocks.downloadFactory });
  mocks.createServer.mockReset().mockResolvedValue(mocks.server);
  mocks.gcStaticHostStore.mockReset().mockResolvedValue(undefined);
  mocks.createStaticHostExtension.mockReset().mockReturnValue(mocks.staticHostFactory);
  mocks.getVersion.mockReset().mockResolvedValue('0.11.0');
  mocks.createUpdateChecker.mockReset().mockReturnValue(mocks.updateChecker);
  mocks.fetchLatestVersionFromNpm.mockReset().mockResolvedValue('0.11.0');
  mocks.UserProfiles.mockReset().mockImplementation(function () {
    return mocks.userProfiles;
  });
  mocks.userProfiles.load.mockReset().mockResolvedValue(undefined);
  mocks.userProfiles.gc.mockReset().mockResolvedValue(undefined);
  mocks.userProfiles.unlinkAll.mockReset().mockResolvedValue([]);
  mocks.updateChecker.getStatus.mockReset().mockResolvedValue(null);
}

describe('main — file download bootstrap wiring', () => {
  let processOn: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMocks();
    processOn = vi.spyOn(process, 'on').mockImplementation(() => process);
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    processOn.mockRestore();
    log.mockRestore();
    warn.mockRestore();
  });

  it('shares the bootstrapped manager between the HTTP route and every conversation extension factory', async () => {
    await main({ portOverride: 4321 });

    expect(mocks.bootstrapFileDownloads).toHaveBeenCalledWith(
      expect.objectContaining({ validConversationIds: new Set([agentConversationId(mocks.config.managerRoot), 'conversation-1']) }),
    );
    expect(mocks.userProfiles.load).toHaveBeenCalledOnce();
    expect(mocks.userProfiles.gc).toHaveBeenCalledWith(new Set([agentConversationId(mocks.config.managerRoot), 'conversation-1']), new Set());
    expect(mocks.scanWorkspaceModel).toHaveBeenCalledWith({ roots: ['/workspace'], onWarning: expect.any(Function) });
    expect(PimoteConversationManager.create).toHaveBeenCalledWith(
      mocks.config,
      expect.anything(),
      expect.objectContaining({ fileDownloadFactory: mocks.downloadFactory, managerExtensionFactory: expect.anything() }),
    );
    expect(mocks.createServer).toHaveBeenCalledWith(
      mocks.config,
      mocks.conversationManager,
      mocks.conversationRecords,
      expect.anything(),
      expect.anything(),
      undefined,
      mocks.staticHostRegistry,
      mocks.downloadManager,
      mocks.updateChecker,
      expect.anything(),
      expect.anything(),
      expect.anything(), // workspaceListing
      expect.objectContaining({ manifest: expect.any(Function), configRuntime: expect.anything() }),
      expect.anything(), // userProfiles
    );
  });

  it('offers only cached model choices in global settings without opening a conversation', async () => {
    const choice = { provider: 'local', id: 'm1', name: 'Model One' };
    const getAvailableSnapshot = vi.fn(() => [{ ...choice, headers: { Authorization: 'private' } }]);
    mocks.conversationManager.getModelRuntime.mockReturnValueOnce({ getAvailableSnapshot });
    await main();
    const manifest = mocks.createServer.mock.calls[0][12]!.manifest!;
    const settings = await manifest();
    expect(settings.models).toEqual([{ ...choice, harnessId: 'pi', harnessLabel: 'Pi' }]);
    expect(settings.harnesses?.[0].models).toEqual([{ ...choice, availableThinkingLevels: ['off'] }]);

    getAvailableSnapshot.mockImplementationOnce(() => {
      throw new Error('snapshot unavailable');
    });
    expect(await manifest()).toMatchObject({ files: settings.files, models: [], harnesses: [{ id: 'pi', models: [] }] });
    expect(mocks.conversationManager.openConversation).not.toHaveBeenCalled();
  });

  it('shares retained conversation history between startup and WebSocket dependencies', async () => {
    const actualFs = await vi.importActual<typeof fsPromises>('node:fs/promises');
    const repo = await mkdtemp(join(tmpdir(), 'pimote-startup-history-'));
    const id = `history-${randomUUID()}`;
    try {
      await actualFs.mkdir(join(PIMOTE_STATE_DIR, 'conversation-change-history'), { recursive: true });
      execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', repo]);
      await actualFs.writeFile(join(repo, 'working.txt'), 'baseline');
      await main({ portOverride: 4321 });
      const options = mocks.conversationManagerCreate.mock.calls[0][2] as { changeHistoryRecorder?: ConversationChangeRecorder };
      const dependencies = mocks.createServer.mock.calls[0][12];
      expect(options.changeHistoryRecorder).toBeDefined();
      expect(dependencies?.changeHistoryRecorder).toBeDefined();
      mocks.realpath.mockImplementation(actualFs.realpath);
      await options.changeHistoryRecorder!.ensureBaseline(id, repo, join(repo, 'conversation.jsonl'));
      const history = await (dependencies!.changeHistoryRecorder as ConversationChangeRecorder).read(id);
      expect(history?.points).toHaveLength(1);
      await dependencies!.changeHistoryRecorder!.delete(id);
      expect(await options.changeHistoryRecorder!.read(id)).toBeUndefined();
    } finally {
      await actualFs.rm(join(PIMOTE_STATE_DIR, 'conversation-change-history', `${id}.jsonl`), { force: true });
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it('does not construct or warm the update checker when update checks are disabled', async () => {
    mocks.config.updateCheck = false;

    await main();

    expect(mocks.getVersion).not.toHaveBeenCalled();
    expect(mocks.createUpdateChecker).not.toHaveBeenCalled();
    expect(mocks.fetchLatestVersionFromNpm).not.toHaveBeenCalled();
    expect(mocks.updateChecker.getStatus).not.toHaveBeenCalled();
    expect(mocks.createServer).toHaveBeenCalledWith(
      mocks.config,
      mocks.conversationManager,
      mocks.conversationRecords,
      expect.anything(),
      expect.anything(),
      undefined,
      mocks.staticHostRegistry,
      mocks.downloadManager,
      undefined,
      expect.anything(),
      expect.anything(),
      expect.anything(), // workspaceListing
      expect.objectContaining({ manifest: expect.any(Function), configRuntime: expect.anything() }),
      expect.anything(), // userProfiles
    );
  });

  it('passes a null allow-list to download bootstrap when strict conversation enumeration fails, preserving all persisted registrations', async () => {
    mocks.conversationRecords.listConversationRecords.mockRejectedValueOnce(new Error('temporary I/O failure'));

    await main();

    expect(mocks.bootstrapFileDownloads).toHaveBeenCalledWith(expect.objectContaining({ validConversationIds: null }));
    expect(mocks.gcStaticHostStore).not.toHaveBeenCalled();
  });

  it('suppresses the sweep when a scanner warning reports root-access failure', async () => {
    mocks.scanWorkspaceModel.mockImplementationOnce(async (options: { onWarning: (warning: unknown) => void }) => {
      options.onWarning({ path: '/workspace', operation: 'readdir', error: new Error('EACCES: permission denied') });
      return {
        roots: [
          {
            kind: 'workspace',
            path: '/workspace/project',
            via: 'scan',
            entry: { path: '/workspace/project', name: 'project', nature: 'code' },
            children: [],
          },
        ],
      };
    });

    await main();

    // The root's conversations could not be enumerated — never a partial allow-list.
    expect(mocks.bootstrapFileDownloads).toHaveBeenCalledWith(expect.objectContaining({ validConversationIds: null }));
    expect(mocks.gcStaticHostStore).not.toHaveBeenCalled();
    expect(mocks.conversationRecords.listConversationRecords).not.toHaveBeenCalled();
  });

  it('permits the sweep on below-root and Agent metadata warnings', async () => {
    mocks.scanWorkspaceModel.mockImplementationOnce(async (options: { onWarning: (warning: unknown) => void }) => {
      options.onWarning({ path: '/workspace/unreadable-sub', operation: 'readdir', error: new Error('EACCES') });
      options.onWarning({ path: '/workspace/dangling', operation: 'realpath', error: new Error('ENOENT') });
      options.onWarning({ path: '/workspace/project/.pimote/agent.json', operation: 'readFile', error: new Error('EACCES') });
      // A content warning at a root path is still content, not root access.
      options.onWarning({ path: '/workspace', operation: 'readFile', error: new Error('EACCES') });
      return {
        roots: [
          {
            kind: 'workspace',
            path: '/workspace/project',
            via: 'scan',
            entry: { path: '/workspace/project', name: 'project', nature: 'code' },
            children: [],
          },
        ],
      };
    });

    await main();

    expect(mocks.gcStaticHostStore).toHaveBeenCalledWith(
      expect.objectContaining({ validConversationIds: new Set([agentConversationId(mocks.config.managerRoot), 'conversation-1']) }),
    );
    expect(mocks.bootstrapFileDownloads).toHaveBeenCalledWith(
      expect.objectContaining({ validConversationIds: new Set([agentConversationId(mocks.config.managerRoot), 'conversation-1']) }),
    );
  });

  it('enumerates canonical entry paths and reach paths exactly once each', async () => {
    const sharedEntry = { path: '/workspace/shared', name: 'shared', nature: 'code' };
    const sharedChildren = [
      { kind: 'workspace', path: '/workspace/shared/member', via: 'shortcut', entry: { path: '/external/member', name: 'member', nature: 'code' }, children: [] },
    ];
    mocks.scanWorkspaceModel.mockImplementationOnce(async () => ({
      roots: [
        { kind: 'workspace', path: '/workspace/shared', via: 'scan', entry: sharedEntry, children: sharedChildren },
        // Same entry again via a shortcut occurrence reusing first-discovery children.
        { kind: 'workspace', path: '/workspace/other/shared-link', via: 'shortcut', entry: sharedEntry, children: sharedChildren },
      ],
    }));
    // The manager root is outside discovery: its records are enumerated
    // separately, once.
    mocks.conversationRecords.listConversationRecords.mockImplementation(async (workspacePath: string) =>
      workspacePath === '/srv/manager-home' ? [{ id: 'manager-conversation' }] : [{ id: 'conversation-1' }],
    );

    await main();

    // Identity and reach paths alike: pi's conversation-directory encoding is
    // lexical, so alias/reach paths hold their own conversation directories — the
    // sweep must never drop registrations recorded there. Duplicate
    // occurrences collapse to one enumeration per path.
    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledTimes(5);
    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledWith('/workspace/shared', { failOnError: true });
    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledWith('/external/member', { failOnError: true });
    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledWith('/workspace/shared/member', { failOnError: true });
    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledWith('/workspace/other/shared-link', { failOnError: true });
    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledWith('/srv/manager-home', { failOnError: true });
    expect(mocks.bootstrapFileDownloads).toHaveBeenCalledWith(
      expect.objectContaining({ validConversationIds: new Set([agentConversationId(mocks.config.managerRoot), 'conversation-1', 'manager-conversation']) }),
    );
  });

  it.for(['repo', 'agent'])('retains pinned conversations from %s sources outside scan roots at boot', async (kind, { onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'pimote-source-agent-'));
    onTestFinished(async () => {
      mocks.extensionDirectory = undefined;
      await rm(dir, { recursive: true, force: true });
    });
    mocks.extensionDirectory = dir;
    await writeFile(join(dir, 'SOUL.md'), 'Outside the scan roots');
    const entry = kind === 'agent' ? { kind, path: dir } : { kind, path: dir, name: 'Designer', branch: null, dirty: false, ahead: 0, behind: 0 };
    await writeFile(
      join(dir, 'source.mjs'),
      `
      export default ({ workspaces }) => workspaces.registerSource({
        id: 'agent-source',
        list: async () => [${JSON.stringify(entry)}],
      });
    `,
    );
    await main();
    expect(mocks.userProfiles.gc).toHaveBeenCalledWith(new Set(['conversation-1', agentConversationId(mocks.config.managerRoot), agentConversationId(dir)]), new Set());
  });

  it('preserves Agent links when a workspace source cannot be enumerated', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'pimote-missing-source-'));
    onTestFinished(async () => {
      mocks.extensionDirectory = undefined;
      await rm(dir, { recursive: true, force: true });
    });
    mocks.extensionDirectory = dir;
    await writeFile(
      join(dir, 'source.mjs'),
      `export default ({workspaces}) => workspaces.registerSource({
      id:'offline', list:async () => { throw new Error('source offline'); }
    });`,
    );
    await main();
    expect(mocks.userProfiles.gc).not.toHaveBeenCalled();
    expect(mocks.gcStaticHostStore).not.toHaveBeenCalled();
  });

  it('suppresses the sweep when the scan work budget was exceeded', async () => {
    mocks.scanWorkspaceModel.mockImplementationOnce(async (options: { onWarning: (warning: unknown) => void }) => {
      options.onWarning({ path: '/workspace/huge', operation: 'budget', error: new Error('visit budget exceeded') });
      return {
        roots: [
          {
            kind: 'workspace',
            path: '/workspace/project',
            via: 'scan',
            entry: { path: '/workspace/project', name: 'project', nature: 'code' },
            children: [],
          },
        ],
      };
    });

    await main();

    // A truncated scan cannot prove its own completeness — never a partial
    // allow-list.
    expect(mocks.bootstrapFileDownloads).toHaveBeenCalledWith(expect.objectContaining({ validConversationIds: null }));
    expect(mocks.gcStaticHostStore).not.toHaveBeenCalled();
    expect(mocks.conversationRecords.listConversationRecords).not.toHaveBeenCalled();
  });
});

describe('main — Apps configuration reload', () => {
  interface TestAppStoreState {
    file: AppStoreFile;
  }

  interface TestCaddyState {
    server?: CaddyHttpServerConfig;
    unavailable: boolean;
  }

  function mockConfigReads(content: string) {
    const disk = { content };
    const originalReadFile = fsPromises.readFile;
    vi.spyOn(fsPromises, 'readFile').mockImplementation((...args: Parameters<typeof fsPromises.readFile>) => {
      if (args[0] === PIMOTE_CONFIG_PATH) {
        return Promise.resolve(disk.content);
      }
      return originalReadFile(...args);
    });
    return disk;
  }

  beforeEach(() => {
    resetMocks();
    vi.spyOn(process, 'on').mockImplementation(() => process);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('closes and restores routes on config changes, and warns when Caddy cannot confirm removal', async () => {
    const apps = {
      publicUrlTemplate: 'https://{slug}.apps.example.com',
      caddyAdminUrl: 'http://127.0.0.1:2019',
      caddyListen: '127.0.0.1:8080',
      caddyServerName: 'pimote_apps',
    };
    const bootConfig = { ...mocks.config, apps };
    mocks.loadConfig.mockResolvedValueOnce(bootConfig);
    const disk = mockConfigReads(JSON.stringify(bootConfig));
    const storeState: TestAppStoreState = {
      file: {
        version: 1,
        apps: [{ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      },
    };
    vi.spyOn(FileAppStore.prototype, 'read').mockImplementation(async () => storeState.file);
    vi.spyOn(FileAppStore.prototype, 'write').mockImplementation(async (file) => {
      storeState.file = file;
    });
    const gatewayState = { gateways: [] as Array<CaddyGatewayConfig> };
    vi.spyOn(FileAppGatewayStore.prototype, 'read').mockImplementation(async () => gatewayState.gateways);
    vi.spyOn(FileAppGatewayStore.prototype, 'write').mockImplementation(async (gateways) => {
      gatewayState.gateways = [...gateways];
    });
    const caddy: TestCaddyState = { unavailable: false };
    const closeStarted = Promise.withResolvers<void>();
    const closeReleased = Promise.withResolvers<void>();
    const holdClose = { enabled: false };
    const fetchCaddy: typeof fetch = async (_input, init) => {
      if (caddy.unavailable) {
        throw new Error('connection refused');
      }
      if (init?.method === 'GET') {
        return new Response(JSON.stringify({ apps: { http: { servers: caddy.server ? { pimote_apps: caddy.server } : {} } } }), {
          status: 200,
          headers: { ETag: '"/config/ example"' },
        });
      }
      if (init?.method === 'POST') {
        const next = JSON.parse(String(init.body)) as CaddyHttpServerConfig;
        if (holdClose.enabled && next.listen.length === 0) {
          closeStarted.resolve();
          await closeReleased.promise;
        }
        caddy.server = next;
      }
      return new Response('{}', { status: 200 });
    };
    const client = CaddyAdminClient.fromConfig(apps, { fetchImpl: fetchCaddy });
    vi.spyOn(CaddyAdminClient, 'fromConfig').mockReturnValue(client);
    const sendToClient = vi.fn();
    mocks.server.clientRegistry.set('client', { sendToClient });

    await main();
    const settings = (mocks.createServer.mock.calls as Array<Array<unknown>>)[0]?.[12] as WsServerDependencies;
    const runtime = settings.configRuntime;
    const service = settings.getAppService?.();
    if (!runtime || !service) {
      throw new Error('Apps were not configured');
    }
    expect(caddy.server?.routes).toEqual(expect.arrayContaining([expect.objectContaining({ match: [{ host: ['demo.apps.example.com'] }] })]));

    holdClose.enabled = true;
    disk.content = JSON.stringify({ ...runtime.snapshot(), apps: undefined });
    const disabling = runtime.reloadFromDisk();
    await closeStarted.promise;
    expect(runtime.capabilities().apps).toBe(false);
    expect(sendToClient).toHaveBeenCalledWith(expect.objectContaining({ type: 'server_capabilities', apps: false }));
    expect(caddy.server?.routes).toEqual(expect.arrayContaining([expect.objectContaining({ match: [{ host: ['demo.apps.example.com'] }] })]));
    closeReleased.resolve();
    await disabling;
    expect(caddy.server?.listen).toEqual([]);
    expect(storeState.file.apps.map(({ slug }) => slug)).toEqual(['demo']);

    disk.content = JSON.stringify({ ...runtime.snapshot(), apps });
    await runtime.reloadFromDisk();
    expect(sendToClient).toHaveBeenCalledWith(expect.objectContaining({ type: 'server_capabilities', apps: true }));
    expect(caddy.server?.routes).toEqual(expect.arrayContaining([expect.objectContaining({ match: [{ host: ['demo.apps.example.com'] }] })]));

    caddy.unavailable = true;
    disk.content = JSON.stringify({ ...runtime.snapshot(), apps: undefined });
    await runtime.reloadFromDisk();
    expect(service.syncState()).toMatchObject({ status: 'error', error: expect.any(String) });
    expect(runtime.capabilities().apps).toBe(false);
    expect(caddy.server?.routes).toEqual(expect.arrayContaining([expect.objectContaining({ match: [{ host: ['demo.apps.example.com'] }] })]));
    expect(console.warn).toHaveBeenCalled();
    expect(storeState.file.apps.map(({ slug }) => slug)).toEqual(['demo']);
    service.stop();
  });

  it('updates Apps routes and capability while simultaneous roots reloads are pending', async () => {
    const apps = {
      publicUrlTemplate: 'https://{slug}.apps.example.com',
      caddyAdminUrl: 'http://127.0.0.1:2019',
      caddyListen: '127.0.0.1:8080',
      caddyServerName: 'pimote_apps',
    };
    const nextApps = { ...apps, caddyServerName: 'new_apps' };
    const bootConfig = { ...mocks.config, apps };
    mocks.loadConfig.mockResolvedValueOnce(bootConfig);
    const disk = mockConfigReads(JSON.stringify(bootConfig));
    const catalog: AppStoreFile = {
      version: 1,
      apps: [{ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4400', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
    };
    vi.spyOn(FileAppStore.prototype, 'read').mockResolvedValue(catalog);
    const gateways = { entries: [] as Array<CaddyGatewayConfig> };
    vi.spyOn(FileAppGatewayStore.prototype, 'read').mockImplementation(async () => gateways.entries);
    vi.spyOn(FileAppGatewayStore.prototype, 'write').mockImplementation(async (entries) => {
      gateways.entries = [...entries];
    });
    const servers = new Map<string, CaddyHttpServerConfig>();
    const fetchCaddy: typeof fetch = async (input, init) => {
      if (init?.method === 'GET') {
        return new Response(JSON.stringify({ apps: { http: { servers: Object.fromEntries(servers) } } }), {
          status: 200,
          headers: { ETag: '"/config/ example"' },
        });
      }
      const name = new URL(String(input)).pathname.split('/').at(-1);
      if (!name) {
        throw new Error('Missing Caddy server name');
      }
      servers.set(name, JSON.parse(String(init?.body)) as CaddyHttpServerConfig);
      return new Response('{}', { status: 200 });
    };
    vi.spyOn(CaddyAdminClient, 'fromConfig').mockImplementation((config) => new CaddyAdminClient({ ...config, fetchImpl: fetchCaddy }));
    const rootsReload = Promise.withResolvers<void>();
    const rootsFinished = { value: false };
    const replaceRoots = vi.spyOn(RepoIndex.prototype, 'replaceRoots').mockImplementation(async () => {
      await rootsReload.promise;
      rootsFinished.value = true;
    });
    const sendToClient = vi.fn();
    mocks.server.clientRegistry.set('client', { sendToClient });

    await main();
    const settings = (mocks.createServer.mock.calls as Array<Array<unknown>>)[0]?.[12] as WsServerDependencies;
    const runtime = settings.configRuntime;
    if (!runtime) {
      throw new Error('Config runtime is unavailable');
    }
    disk.content = JSON.stringify({ ...runtime.snapshot(), roots: ['/new-root'], apps: nextApps });
    const reconfiguring = runtime.reloadFromDisk();
    await vi.waitFor(() => expect(servers.get('pimote_apps')?.listen).toEqual([]));
    await vi.waitFor(() => expect(servers.get('new_apps')?.routes).toEqual(expect.arrayContaining([expect.objectContaining({ match: [{ host: ['demo.apps.example.com'] }] })])));
    expect(rootsFinished.value).toBe(false);
    rootsReload.resolve();
    await reconfiguring;
    expect(rootsFinished.value).toBe(true);

    disk.content = JSON.stringify({ ...runtime.snapshot(), apps: undefined });
    await runtime.reloadFromDisk();
    expect(servers.get('new_apps')?.listen).toEqual([]);
    sendToClient.mockClear();
    const enableRootsReload = Promise.withResolvers<void>();
    const enableRootsFinished = { value: false };
    replaceRoots.mockImplementation(async () => {
      await enableRootsReload.promise;
      enableRootsFinished.value = true;
    });
    disk.content = JSON.stringify({ ...runtime.snapshot(), roots: ['/other-root'], apps: nextApps });
    const enabling = runtime.reloadFromDisk();
    await vi.waitFor(() => expect(sendToClient).toHaveBeenCalledWith(expect.objectContaining({ type: 'server_capabilities', apps: true })));
    expect(servers.get('new_apps')?.routes).toEqual(expect.arrayContaining([expect.objectContaining({ match: [{ host: ['demo.apps.example.com'] }] })]));
    expect(enableRootsFinished.value).toBe(false);
    enableRootsReload.resolve();
    await enabling;
    expect(enableRootsFinished.value).toBe(true);
    expect(sendToClient).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'server_capabilities', apps: false }));
    settings.getAppService?.()?.stop();
  });
});

// The manager toolset's port wiring: drive the tools registered at the
// single ManagerToolContext construction site through the real extension
// factory main() hands to the normal conversation manager, against the mocked
// server internals the construction site composes over.
describe('main — manager toolset port wiring', () => {
  let processOn: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  interface FakeToolDef {
    name: string;
    parameters: { type?: string; properties?: Record<string, unknown> };
    annotations: { readOnlyHint?: boolean };
    execute: (...args: Array<unknown>) => Promise<{ details?: any; structuredContent: any }>;
  }

  /** Run main(), then register the manager extension's tools against a fake
   *  ExtensionAPI and return them for direct execution. */
  async function registeredManagerTools(options: Parameters<typeof main>[0] = { portOverride: 4321 }): Promise<Array<FakeToolDef>> {
    await main(options);
    expect(mocks.conversationManagerCreate).toHaveBeenCalledTimes(1);
    const { managerExtensionFactory } = mocks.conversationManagerCreate.mock.calls[0][2];
    const toolDefs: Array<FakeToolDef> = [];
    (managerExtensionFactory as (pi: unknown) => void)({
      registerTool(def: FakeToolDef) {
        toolDefs.push(def);
      },
      on() {},
      events: { emit() {}, on: () => () => {} },
    });
    return toolDefs;
  }

  function toolNamed(tools: Array<FakeToolDef>, name: string): FakeToolDef {
    const def = tools.find((tool) => tool.name === name);
    if (!def) {
      throw new Error(`${name} not registered`);
    }
    return def;
  }

  const alphaWorkspace = { path: '/workspace/alpha', name: 'alpha', nature: 'code' as const };
  const betaWorkspace = { path: '/workspace/beta', name: 'beta', nature: 'code' as const };

  beforeEach(() => {
    resetMocks();
    processOn = vi.spyOn(process, 'on').mockImplementation(() => process);
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    processOn.mockRestore();
    log.mockRestore();
    warn.mockRestore();
  });

  it('registers exactly the pinned manager toolset, with pimote_find_workspaces read-only', async () => {
    const tools = await registeredManagerTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        'pimote_find_workspaces',
        'pimote_find_tasks',
        'pimote_task_choices',
        'pimote_create_task',
        'pimote_search_tasks',
        'pimote_task_transcript',
        'pimote_isolate_task_checkout',
        'pimote_archive_tasks',
        'pimote_restore_task',
        'pimote_inspect_completion',
        'pimote_accept_completion',
        'pimote_unarchive_conversation',
        'pimote_list_users',
        'pimote_get_rotation',
        'pimote_subscribe_work_queue',
        'pimote_peek_conversation',
        'pimote_switch_conversation',
        'pimote_unsubscribe_work_queue',
        'pimote_answer_question',
        'pimote_read_conversation',
        'pimote_close_conversations',
        'pimote_park_conversations',
        'pimote_unpark_conversations',
        'pimote_set_conversation_lock',
        'pimote_schedule_follow_up',
        'pimote_find_conversations',
        'pimote_touch_workspace',
        'pimote_start_conversation',
        'pimote_resume_conversation',
        'pimote_set_theme',
        'pimote_theme_demo',
        'pimote_archive_conversations',
        'pimote_create_workspace',
        'pimote_update_workspace',
        'pimote_update_hub_members',
        'pimote_disband_hub',
      ].sort(),
    );
    const list = toolNamed(tools, 'pimote_find_workspaces');
    expect(list.annotations.readOnlyHint).toBe(true);
    expect(Object.keys(list.parameters.properties ?? {}).sort()).toEqual(['hub', 'includeArchived', 'nature', 'query']);
  });

  it('wires manager hub disband to the workspace registry', async () => {
    mocks.workspaceRegistry.disbandHub.mockResolvedValue({ removedWorktreePaths: ['/workspace/hub/api'] });
    const result = await toolNamed(await registeredManagerTools(), 'pimote_disband_hub').execute('call-1', { hubPath: '/workspace/hub' }, undefined, undefined, {});

    expect(mocks.workspaceRegistry.disbandHub).toHaveBeenCalledWith('/workspace/hub');
    expect(result.structuredContent).toMatchObject({ removedWorktreePaths: ['/workspace/hub/api'] });
  });

  it('wires pimote_find_workspaces: WorkspaceInfo defaults materialized and live counts enriched through the conversation manager', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([
      { path: '/workspace/alpha', name: 'alpha', nature: 'code' },
      { path: '/workspace/agents/ada', name: 'ada', nature: 'agent', agent: { name: 'Ada' } },
    ]);
    mocks.conversationManager.getAllConversations.mockReturnValue([
      { slotState: { id: 's1', status: 'idle', needsAttention: false }, workspacePath: '/workspace/alpha' },
      { slotState: { id: 's2', status: 'working', needsAttention: true }, workspacePath: '/workspace/alpha' },
    ]);

    const result = await toolNamed(await registeredManagerTools(), 'pimote_find_workspaces').execute('call-1', {}, undefined, undefined, {});

    expect(result.structuredContent.workspaces).toEqual([
      {
        path: '/workspace/alpha',
        name: 'alpha',
        nature: 'code',
        shortcutCount: 0,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        taskCount: 0,
        archivedTaskCount: 0,
        activeConversationCount: 2,
        externalProcessCount: 0,
      },
      {
        path: '/workspace/agents/ada',
        name: 'ada',
        nature: 'agent',
        agent: { name: 'Ada' },
        shortcutCount: 0,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        activeConversationCount: 0,
        externalProcessCount: 0,
      },
    ]);
  });

  it('drops stale archived references from the work queue at boot', async () => {
    const { UserProfiles } = await vi.importActual<typeof UserProfilesModule>('./user-profiles.js');
    const path = join(testStateDir, 'stale-profiles.json');
    const profiles = new UserProfiles(path);
    const workspacePath = '/workspace/project';
    const kept = { conversationId: 'kept', workspacePath };
    await profiles.link('alice', { conversationId: 'archived', workspacePath });
    await profiles.link('alice', kept);
    await profiles.select('alice', 'archived');
    mocks.UserProfiles.mockImplementationOnce(function () {
      return new UserProfiles(path);
    });
    const records = ['archived', 'kept'].map((id) => ({
      id,
      path: `/conversations/${id}.jsonl`,
      created: new Date(),
      modified: new Date(),
      messageCount: 2,
      firstMessage: 'Hello',
    }));
    mocks.conversationRecords.listConversationRecords.mockImplementation(async (workspace: string) => (workspace === workspacePath ? records : []));
    mocks.conversationMetadataStore.isArchived.mockImplementation((file: string) => file === '/conversations/archived.jsonl');

    const queue = toolNamed(await registeredManagerTools(), 'pimote_get_rotation');
    const result = await queue.execute('call-1', { username: 'alice' }, undefined, undefined, {});

    expect(result.structuredContent.rows).toEqual([expect.objectContaining({ conversationId: publicId('kept') })]);
    await profiles.load();
    expect(profiles.get('alice')).toEqual([kept]);
    expect(profiles.selection('alice')).toBeNull();
    expect(mocks.gcStaticHostStore).toHaveBeenCalledWith(
      expect.objectContaining({ validConversationIds: new Set([agentConversationId(mocks.config.managerRoot), 'archived', 'kept']) }),
    );
  });

  it('wires listDiskConversations: search lists every workspace through ConversationRecords and enriches with the archived lookup', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace, betaWorkspace]);
    mocks.conversationRecords.listConversationRecords.mockImplementation(async (workspacePath: string) =>
      workspacePath === '/workspace/alpha'
        ? [
            {
              id: 's1',
              path: '/conversations/s1.jsonl',
              name: 'Fix login',
              created: new Date('2025-06-01T00:00:00Z'),
              modified: new Date('2025-06-02T00:00:00Z'),
              messageCount: 3,
              firstMessage: 'login broken',
            },
          ]
        : [],
    );
    mocks.conversationMetadataStore.getArchivedLookup.mockReturnValue(new Map([['/conversations/s1.jsonl', true]]));

    const result = await toolNamed(await registeredManagerTools(), 'pimote_find_conversations').execute(
      'call-1',
      { query: 'login', includeArchived: true },
      undefined,
      undefined,
      {},
    );

    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledWith('/workspace/alpha', { signal: undefined });
    expect(mocks.conversationRecords.listConversationRecords).toHaveBeenCalledWith('/workspace/beta', { signal: undefined });
    expect(mocks.conversationMetadataStore.getArchivedLookup).toHaveBeenCalledWith(['/conversations/s1.jsonl']);
    expect(result.structuredContent.conversations).toEqual([
      {
        id: publicId('s1'),
        name: 'Fix login',
        firstMessage: 'login broken',
        modified: '2025-06-02T00:00:00.000Z',
        workspacePath: '/workspace/alpha',
        open: false,
        archived: true,
        messageCount: 3,
      },
    ]);
  });

  it('delivers Ask Manager to the pinned Agent without opening a Pi session', async () => {
    const submit = vi.fn(async () => undefined);
    mocks.conversationManager.openConversation.mockResolvedValue('manager-1');
    mocks.conversationManager.getAgent.mockReturnValue({ submit, folder: mocks.config.managerRoot });
    await main({ portOverride: 4321 });
    const tools: Array<FakeToolDef> = [];
    mocks.conversationManagerCreate.mock.calls[0][2].askManagerFactory?.({ registerTool: (tool: FakeToolDef) => tools.push(tool), on() {} });
    const ask = toolNamed(tools, 'pimote_ask_manager');
    expect(ask).toMatchObject({ exposure: 'deferred' });
    const ctx = { cwd: '/workspace/alpha', sessionManager: { getSessionId: () => 'origin-1', getSessionName: () => 'Release planning' } };
    await expect(ask.execute('blank', { message: '  ' }, undefined, undefined, ctx)).rejects.toThrow(/blank/);
    expect(mocks.conversationManager.openConversation).not.toHaveBeenCalled();

    const result = await ask.execute('send', { message: '  Find my last release conversation.  ' }, undefined, undefined, ctx);
    expect(mocks.conversationManager.openConversation).toHaveBeenCalledExactlyOnceWith(mocks.config.managerRoot);
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Release planning.*origin-1[\s\S]*Find my last release conversation\.$/));
    expect(result.structuredContent).toEqual({ conversationId: publicId('manager-1'), url: `/conversations/${publicId('manager-1')}` });
    expect(result.details).toEqual({ conversationId: publicId('manager-1') });
  });

  it('wires openConversation: start_conversation broadcasts before prompting the firstMessage', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationManager.openConversation.mockResolvedValue('sess-9');
    const order: Array<string> = [];
    const prompt = vi.fn(async () => {
      order.push('prompt');
    });
    mocks.conversationManager.getConversation.mockReturnValue({ session: { sessionFile: '/conversations/sess-9.jsonl', prompt }, workspacePath: '/workspace/alpha' });
    const firstClient = vi.fn(() => order.push('first-client'));
    const secondClient = vi.fn(() => order.push('second-client'));
    mocks.server.clientRegistry.set('first', { sendToClient: firstClient });
    mocks.server.clientRegistry.set('second', { sendToClient: secondClient });

    const tools = await registeredManagerTools();
    const withMessage = await toolNamed(tools, 'pimote_start_conversation').execute(
      'call-1',
      { workspacePath: '/workspace/alpha', firstMessage: 'do the thing' },
      undefined,
      undefined,
      {},
    );

    expect(prompt).toHaveBeenCalledWith('do the thing');
    expect(order.slice(-3)).toEqual(['first-client', 'second-client', 'prompt']);
    expect(firstClient).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation_opened', conversationId: 'sess-9', workspace: alphaWorkspace }));
    expect(secondClient).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation_opened', conversationId: 'sess-9', workspace: alphaWorkspace }));
    expect(withMessage.structuredContent).toEqual({ conversationId: publicId('sess-9'), workspacePath: '/workspace/alpha', firstMessageSent: true });
    expect(tools.map((tool) => tool.name)).toContain('pimote_create_task');
  });

  it('unarchives a conversation without opening it or publishing an open event', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationRecords.resolveConversationPath.mockResolvedValue('/conversations/s3.jsonl');
    mocks.conversationMetadataStore.isArchived.mockReturnValue(true);
    const sendToClient = vi.fn();
    mocks.server.clientRegistry.set('client', { sendToClient });
    const tools = await registeredManagerTools();
    const result = await toolNamed(tools, 'pimote_unarchive_conversation').execute('call', { conversationId: publicId('s3') });
    expect(result.structuredContent).toEqual({ conversationId: publicId('s3'), workspacePath: alphaWorkspace.path, changed: true });
    expect(mocks.conversationMetadataStore.setArchived).toHaveBeenCalledWith('/conversations/s3.jsonl', false);
    expect(mocks.conversationManager.openConversation).not.toHaveBeenCalled();
    expect(sendToClient).toHaveBeenCalledWith({ type: 'conversation_archived', conversationId: 's3', workspacePath: alphaWorkspace.path, archived: false });
    expect(sendToClient).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation_opened' }));
  });

  it('broadcasts an already-open manager resume to every client', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationManager.getConversation.mockReturnValue({ session: {}, workspacePath: '/workspace/alpha' });
    const firstClient = vi.fn();
    const secondClient = vi.fn();
    mocks.server.clientRegistry.set('first', { sendToClient: firstClient });
    mocks.server.clientRegistry.set('second', { sendToClient: secondClient });

    const result = await toolNamed(await registeredManagerTools(), 'pimote_resume_conversation').execute('call-1', { conversationId: 'sess-9' }, undefined, undefined, {});

    expect(result.structuredContent).toEqual({ conversationId: publicId('sess-9'), workspacePath: '/workspace/alpha', outcome: 'already_open' });
    expect(firstClient).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation_opened', conversationId: 'sess-9', workspace: alphaWorkspace }));
    expect(secondClient).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation_opened', conversationId: 'sess-9', workspace: alphaWorkspace }));
  });

  it('opens the pinned Agent conversation and sends the first message there', async () => {
    const workspacePath = '/workspace/agents/ada';
    const conversationId = agentConversationId(workspacePath);
    const submit = vi.fn();
    mocks.workspaceRegistry.list.mockResolvedValue([{ path: workspacePath, name: 'ada', nature: 'agent', agent: { name: 'Ada' } }]);
    mocks.conversationManager.openConversation.mockResolvedValue(conversationId);
    mocks.conversationManager.getAgent.mockImplementation((id) => (id === conversationId ? { folder: workspacePath, submit } : undefined));

    const result = await toolNamed(await registeredManagerTools(), 'pimote_start_conversation').execute(
      'call-1',
      { workspacePath, firstMessage: 'Hello' },
      undefined,
      undefined,
      {},
    );

    expect(submit).toHaveBeenCalledWith('Hello');
    expect(result.structuredContent).toEqual({ conversationId: publicId(conversationId), workspacePath, firstMessageSent: true });
  });

  it('wires archiveConversations for an open conversation: canonical archive on the slot file, slot evicted, clients notified', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationManager.getConversation.mockReturnValue({ session: { sessionFile: '/conversations/s1.jsonl' }, workspacePath: '/workspace/alpha' });
    const broadcast = vi.fn();
    mocks.server.clientRegistry.set('client-1', { sendToClient: broadcast });

    const result = await toolNamed(await registeredManagerTools(), 'pimote_archive_conversations').execute('call-1', { conversationIds: ['s1'] }, undefined, undefined, {});

    expect(mocks.conversationMetadataStore.setArchived).toHaveBeenCalledWith('/conversations/s1.jsonl', true, undefined);
    expect(mocks.conversationManager.closeConversation).toHaveBeenCalledWith('s1');
    // The live slot's session file wins; no disk scan is needed.
    expect(mocks.conversationRecords.resolveConversationPath).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith({ type: 'conversation_archived', conversationId: 's1', workspacePath: '/workspace/alpha', archived: true });
    expect(result.structuredContent.results).toEqual([{ conversationId: publicId('s1'), outcome: 'open_slot_evicted' }]);
  });

  it('reports failed and successful archives in the same manager batch', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationRecords.resolveConversationPath.mockImplementation(async (_path: string, id: string) => `/conversations/${id}.jsonl`);
    mocks.conversationMetadataStore.setArchived.mockImplementation(async (path: string) => {
      if (path === '/conversations/failed.jsonl') {
        throw new Error('Metadata unavailable');
      }
    });
    const result = await toolNamed(await registeredManagerTools(), 'pimote_archive_conversations').execute(
      'archive',
      { conversationIds: ['failed', 'saved'] },
      undefined,
      undefined,
      {},
    );
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        results: [
          { conversationId: publicId('failed'), outcome: 'error', error: 'Metadata unavailable' },
          { conversationId: publicId('saved'), outcome: 'archived' },
        ],
      },
    });
  });

  it('wires archiveConversations for a closed conversation: resolves the record across workspaces, archives on disk, leaves no slot to evict', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace, betaWorkspace]);
    mocks.conversationRecords.resolveConversationPath.mockImplementation(async (_workspacePath: string, conversationId: string) =>
      conversationId === 's2' ? '/conversations/s2.jsonl' : undefined,
    );

    const result = await toolNamed(await registeredManagerTools(), 'pimote_archive_conversations').execute('call-1', { conversationIds: ['s2'] }, undefined, undefined, {});

    expect(mocks.conversationRecords.resolveConversationPath).toHaveBeenCalledWith('/workspace/alpha', 's2');
    expect(mocks.conversationMetadataStore.setArchived).toHaveBeenCalledWith('/conversations/s2.jsonl', true, undefined);
    expect(mocks.conversationManager.closeConversation).not.toHaveBeenCalled();
    expect(result.structuredContent.results).toEqual([{ conversationId: publicId('s2'), outcome: 'archived' }]);
  });

  it.each(['manager', 'WebSocket'])('%s archive gives extensions the saved transcript without waiting for their work', async (entrypoint) => {
    const dir = await mkdtemp(join(tmpdir(), 'pimote-archive-hook-'));
    const live = join(dir, 'live.jsonl');
    const closed = join(dir, 'closed.jsonl');
    const failed = join(dir, 'failed.jsonl');
    const unsaved = join(dir, 'unsaved.jsonl');
    const delivered: Array<{ path: string; transcript: string; additionalExtensionPaths: Array<string> }> = [];
    const work = Promise.withResolvers<void>();
    const disposal = Promise.withResolvers<void>();
    const disposalStarted = vi.fn();
    const drainStarted = vi.fn();
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    let server: ServerModule.PimoteServer | undefined;
    let socket: WebSocket | undefined;
    let port: number | undefined;
    let shuttingDown = false;
    const requests: Array<Promise<unknown>> = [];
    try {
      mocks.extensionDirectory = dir;
      vi.stubGlobal('archiveHookTest', { delivered, work: work.promise, drainStarted });
      await writeFile(
        join(dir, 'subscriber.mjs'),
        `
        import { readFileSync } from 'node:fs';
        export default (context) => {
          const probe = globalThis.archiveHookTest;
          const pending = new Set();
          context.on('conversation_archived', () => {
            pending.add(probe.work);
            return probe.work;
          });
          context.on('conversation_archived', () => { throw new Error('subscriber failed'); });
          context.on('conversation_archived', async (path) => {
            const transcript = readFileSync(path, 'utf8');
            const { cwd } = JSON.parse(transcript.slice(0, transcript.indexOf('\\n')));
            const additionalExtensionPaths = await context.conversations.additionalExtensionPaths(cwd);
            probe.delivered.push({ path, transcript, additionalExtensionPaths });
          });
          context.on('shutdown', async () => {
            probe.drainStarted();
            await Promise.all(pending);
          });
        };
      `,
      );
      const timestamp = '2026-01-01T00:00:00.000Z';
      const message = (id: string, parentId: string | null, content: string) =>
        `${JSON.stringify({ type: 'message', id, parentId, timestamp, message: { role: 'user', content, timestamp: Date.parse(timestamp) } })}\n`;
      for (const [id, path, content] of [
        ['live', live, 'live conversation'],
        ['closed', closed, 'closed conversation'],
        ['failed', failed, 'failed archive'],
      ]) {
        const header = JSON.stringify({ type: 'session', version: 3, id, timestamp, cwd: id === 'live' ? dir : alphaWorkspace.path });
        await writeFile(path, `${header}\n${message('start', null, content)}`);
      }
      const slots = new Map([
        ['live', { session: { sessionFile: live }, workspacePath: alphaWorkspace.path }],
        ['failed', { session: { sessionFile: failed }, workspacePath: alphaWorkspace.path }],
        ['unsaved', { session: { sessionFile: unsaved }, workspacePath: alphaWorkspace.path }],
      ]);
      mocks.conversationManager.getConversation.mockImplementation((id: string) => slots.get(id));
      mocks.conversationManager.closeConversation.mockImplementation(async (id: string) => {
        if (id === 'failed') {
          throw new Error('disposal failed');
        }
        if (id === 'live') {
          disposalStarted();
          await disposal.promise;
          await fsPromises.appendFile(live, message('final', 'start', 'saved during disposal'));
        }
        slots.delete(id);
      });
      mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
      mocks.conversationRecords.resolveConversationPath.mockImplementation(async (_workspace: string, id: string) => ({ live, closed, failed })[id]);
      const archivedFiles = new Set<string>();
      mocks.conversationMetadataStore.isArchived.mockImplementation((path: string) => archivedFiles.has(path));
      mocks.conversationMetadataStore.setArchived.mockImplementation(async (path: string, archived: boolean) => {
        if (archived) {
          archivedFiles.add(path);
        } else {
          archivedFiles.delete(path);
        }
      });
      if (entrypoint === 'WebSocket') {
        const { UserProfiles } = await vi.importActual<typeof UserProfilesModule>('./user-profiles.js');
        mocks.UserProfiles.mockImplementationOnce(function () {
          return new UserProfiles(join(dir, 'profiles.json'));
        });
        const actualServer = await vi.importActual<typeof ServerModule>('./server.js');
        mocks.createServer.mockImplementationOnce(async (...args) => {
          const instance = await actualServer.createServer(...args);
          server = instance;
          return {
            ...instance,
            start: async () => {
              port = await instance.start(0, '127.0.0.1');
            },
          };
        });
      }
      const tools = await registeredManagerTools({ portOverride: 0, loopback: true });
      if (entrypoint === 'WebSocket') {
        socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        await once(socket, 'open');
      }
      const archive = async (conversationIds: Array<string>, archived = true): Promise<void> => {
        if (!socket) {
          const result = await toolNamed(tools, 'pimote_archive_conversations').execute('archive', { conversationIds }, undefined, undefined, {});
          expect(result.structuredContent.results).toEqual(conversationIds.map((conversationId) => expect.objectContaining({ conversationId: publicId(conversationId) })));
          return;
        }
        const command: PimoteCommand = { type: 'archive_conversation', workspacePath: alphaWorkspace.path, conversationIds, archived, id: 'archive' };
        const client = socket;
        const response = new Promise<PimoteResponse>((resolve, reject) => {
          const onClose = () => {
            client.off('message', onMessage);
            reject(new Error('Socket closed before archive response'));
          };
          const onMessage = (data: Buffer) => {
            const message = JSON.parse(data.toString());
            if (message.id === command.id) {
              client.off('message', onMessage);
              client.off('close', onClose);
              resolve(message);
            }
          };
          client.on('message', onMessage);
          client.once('close', onClose);
        });
        client.send(JSON.stringify(command));
        const result = await response;
        if (!result.success) {
          throw new Error(result.error);
        }
      };

      await expect(archive(['failed'])).rejects.toThrow('disposal failed');
      await archive(['unsaved']);
      if (socket) {
        await archive(['closed'], false);
      }
      const archiveCompleted = vi.fn();
      const archiving = archive(['live', 'closed']).then(() => archiveCompleted(), archiveCompleted);
      requests.push(archiving);
      await vi.waitFor(() => expect(disposalStarted).toHaveBeenCalled());
      expect(delivered).not.toContainEqual(expect.objectContaining({ path: live }));
      disposal.resolve();
      await vi.waitFor(() => expect(archiveCompleted).toHaveBeenCalledWith());
      await archive(['live', 'closed']);
      await vi.waitFor(() => expect(delivered).toHaveLength(2));
      expect(delivered).toEqual(
        expect.arrayContaining([
          { path: live, transcript: expect.stringContaining('saved during disposal'), additionalExtensionPaths: [] },
          { path: closed, transcript: expect.stringContaining('closed conversation'), additionalExtensionPaths: [] },
        ]),
      );

      const signal = processOn.mock.calls.find(([event]) => event === 'SIGTERM')?.[1];
      expect(signal).toBeTypeOf('function');
      signal?.();
      shuttingDown = true;
      await vi.waitFor(() => expect(drainStarted).toHaveBeenCalled());
      expect(exit).not.toHaveBeenCalled();
      work.resolve();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    } finally {
      disposal.resolve();
      work.resolve();
      if (socket) {
        socket.terminate();
      }
      if (shuttingDown) {
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      } else {
        await server?.close();
      }
      await Promise.allSettled(requests);
      exit.mockRestore();
      vi.unstubAllGlobals();
      mocks.extensionDirectory = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['not_found', 'metadata_failure'])('keeps profiles unchanged when archive fails: %s', async (failure) => {
    const dir = await mkdtemp(join(tmpdir(), 'pimote-manager-archive-'));
    try {
      const { UserProfiles } = await vi.importActual<typeof UserProfilesModule>('./user-profiles.js');
      const path = join(dir, 'profiles.json');
      const profiles = new UserProfiles(path);
      mocks.UserProfiles.mockImplementationOnce(function () {
        return profiles;
      });
      mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
      if (failure === 'metadata_failure') {
        mocks.conversationRecords.resolveConversationPath.mockResolvedValue('/conversations/s1.jsonl');
        mocks.conversationMetadataStore.setArchived.mockRejectedValue(new Error('metadata failed'));
      }
      const tool = toolNamed(await registeredManagerTools(), 'pimote_archive_conversations');
      const conversation = { conversationId: 's1', workspacePath: alphaWorkspace.path };
      const view = { conversationId: 'child', rootConversationId: 's1', path: ['worker'], workspacePath: alphaWorkspace.path };
      await profiles.link('alice', conversation);
      await profiles.select('alice', 's1');
      await profiles.linkView('alice', view);
      await profiles.link('bob', conversation);
      const events: Array<unknown> = [];
      mocks.server.clientRegistry.set('alice', { user: 'alice', clientId: 'alice', sendToClient: (event: unknown) => events.push(event) });

      const archive = tool.execute('call-1', { conversationIds: ['s1'] }, undefined, undefined, {});
      if (failure === 'metadata_failure') {
        await expect(archive).rejects.toThrow('metadata failed');
      } else {
        expect((await archive).structuredContent.results).toMatchObject([{ conversationId: publicId('s1'), outcome: 'not_found' }]);
      }

      const reloaded = new UserProfiles(path);
      await reloaded.load();
      for (const state of [profiles, reloaded]) {
        expect(state.get('alice')).toEqual([conversation]);
        expect(state.views('alice')).toEqual([view]);
        expect(state.selection('alice')).toBe('s1');
        expect(state.get('bob')).toEqual([conversation]);
      }
      expect(events).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['live', 'closed'])('archives %s conversations from every profile without deleting history', async (firstConversationState) => {
    const dir = await mkdtemp(join(tmpdir(), 'pimote-manager-archive-'));
    try {
      const sessionPaths = new Map([
        ['s1', join(dir, 's1.jsonl')],
        ['s2', join(dir, 's2.jsonl')],
      ]);
      for (const [conversationId, path] of sessionPaths) {
        const entries = [
          { type: 'session', id: conversationId, timestamp: '2026-01-01T00:00:00.000Z', cwd: alphaWorkspace.path },
          { type: 'message', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: `saved conversation ${conversationId}` } },
        ];
        await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
      }
      const { UserProfiles } = await vi.importActual<typeof UserProfilesModule>('./user-profiles.js');
      const profiles = new UserProfiles(join(dir, 'profiles.json'));
      mocks.UserProfiles.mockImplementationOnce(function () {
        return profiles;
      });
      mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
      mocks.conversationRecords.resolveConversationPath.mockImplementation(async (_workspacePath: string, conversationId: string) => sessionPaths.get(conversationId));
      if (firstConversationState === 'live') {
        const slot = {
          session: { sessionFile: sessionPaths.get('s1') },
          workspacePath: alphaWorkspace.path,
          observers: new Map([
            ['alice-a', {}],
            ['bob', {}],
          ]),
        };
        mocks.conversationManager.getConversation.mockImplementation((conversationId: string) => (conversationId === 's1' ? slot : undefined));
      }
      const tools = await registeredManagerTools();
      const s1 = { conversationId: 's1', workspacePath: alphaWorkspace.path };
      const s2 = { conversationId: 's2', workspacePath: alphaWorkspace.path };
      const kept = { conversationId: 'keep', workspacePath: alphaWorkspace.path };
      const child1 = { conversationId: 'child-1', rootConversationId: 's1', path: ['worker'], workspacePath: alphaWorkspace.path };
      const child2 = { conversationId: 'child-2', rootConversationId: 's2', path: ['worker'], workspacePath: alphaWorkspace.path };
      const keptChild = { conversationId: 'child-keep', rootConversationId: 'keep', path: ['worker'], workspacePath: alphaWorkspace.path };
      await profiles.link('alice', s1);
      await profiles.link('alice', s2);
      await profiles.link('alice', kept);
      await profiles.select('alice', 's1');
      await profiles.linkView('alice', child1);
      await profiles.linkView('alice', child2);
      await profiles.linkView('alice', keptChild);
      await profiles.link('bob', s1);
      await profiles.linkView('bob', child1);
      await profiles.link('offline', s2);
      await profiles.linkView('offline', child2);
      await profiles.linkView('viewer', child1);
      await profiles.link('carol', kept);

      const connect = (clientId: string, user: string) => {
        const events: Array<{ type: string; [key: string]: unknown }> = [];
        const sendToClient = (event: { type: string; [key: string]: unknown }) => events.push(event);
        mocks.server.clientRegistry.set(clientId, {
          clientId,
          user,
          sendToClient,
          sendConversationClosedEvent: (conversationId: string, reason: string) => sendToClient({ type: 'conversation_closed', conversationId, reason }),
        });
        return events;
      };
      const aliceA = connect('alice-a', 'alice');
      const aliceB = connect('alice-b', 'alice');
      const bob = connect('bob', 'bob');
      const viewer = connect('viewer', 'viewer');
      const carol = connect('carol', 'carol');

      const result = await toolNamed(tools, 'pimote_archive_conversations').execute('call-1', { conversationIds: ['s1', 's2'] }, undefined, undefined, {});

      expect(result.structuredContent.results).toMatchObject([
        { conversationId: publicId('s1'), outcome: firstConversationState === 'live' ? 'open_slot_evicted' : 'archived' },
        { conversationId: publicId('s2'), outcome: 'archived' },
      ]);
      expect(profiles.get('alice')).toEqual([kept]);
      expect(profiles.views('alice')).toEqual([keptChild]);
      expect(profiles.order('alice')).toEqual(['keep']);
      expect(profiles.selection('alice')).toBeNull();
      expect(profiles.get('bob')).toEqual([]);
      expect(profiles.views('bob')).toEqual([]);
      expect(profiles.views('viewer')).toEqual([]);
      expect(profiles.get('carol')).toEqual([kept]);
      for (const events of [aliceA, aliceB]) {
        expect(events.filter((event) => event.type === 'user_conversations_changed').at(-1)).toMatchObject({
          conversations: [kept],
          views: [keptChild],
          order: ['keep'],
          selectedConversationId: null,
        });
      }
      expect(bob.filter((event) => event.type === 'user_conversations_changed').at(-1)).toMatchObject({ conversations: [], views: [] });
      expect(viewer.filter((event) => event.type === 'user_conversations_changed').at(-1)).toMatchObject({ conversations: [], views: [] });
      expect(carol.filter((event) => event.type === 'user_conversations_changed')).toEqual([]);
      for (const events of [aliceA, aliceB, bob, viewer, carol]) {
        expect(events).toContainEqual(expect.objectContaining({ type: 'conversation_archived', conversationId: 's1', workspacePath: alphaWorkspace.path, archived: true }));
        expect(events).toContainEqual(expect.objectContaining({ type: 'conversation_archived', conversationId: 's2', workspacePath: alphaWorkspace.path, archived: true }));
      }
      if (firstConversationState === 'live') {
        expect(aliceA).toContainEqual(expect.objectContaining({ type: 'conversation_closed', conversationId: 's1', reason: 'archived' }));
        expect(bob).toContainEqual(expect.objectContaining({ type: 'conversation_closed', conversationId: 's1', reason: 'archived' }));
      }
      const reloaded = new UserProfiles(join(dir, 'profiles.json'));
      await reloaded.load();
      expect(reloaded.get('offline')).toEqual([]);
      expect(reloaded.views('offline')).toEqual([]);
      expect(reloaded.get('alice')).toEqual([kept]);
      expect(reloaded.views('alice')).toEqual([keptChild]);
      expect(await readFile(sessionPaths.get('s1')!, 'utf8')).toContain('saved conversation s1');
      expect(await readFile(sessionPaths.get('s2')!, 'utf8')).toContain('saved conversation s2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('wires resumeConversation for an archived record: opens the original file, clears metadata, and broadcasts the state change', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationRecords.resolveConversationPath.mockResolvedValue('/conversations/s3.jsonl');
    mocks.conversationMetadataStore.isArchived.mockReturnValue(true);
    mocks.conversationManager.openConversation.mockResolvedValue('s3');
    const slot = {
      session: { sessionFile: '/conversations/s3.jsonl', sessionName: 'old', messages: [] },
      workspacePath: '/workspace/alpha',
      slotState: { status: 'idle', needsAttention: false },
    };
    mocks.conversationManager.getConversation.mockReturnValueOnce(undefined).mockReturnValue(slot);
    const broadcast = vi.fn();
    mocks.server.clientRegistry.set('client-1', { sendToClient: broadcast });

    const result = await toolNamed(await registeredManagerTools(), 'pimote_resume_conversation').execute('call-1', { conversationId: 's3' }, undefined, undefined, {});

    expect(mocks.conversationManager.openConversation).toHaveBeenCalledWith('/workspace/alpha', '/conversations/s3.jsonl');
    expect(mocks.conversationMetadataStore.setArchived).toHaveBeenCalledWith('/conversations/s3.jsonl', false);
    expect(broadcast).toHaveBeenCalledWith({ type: 'conversation_archived', conversationId: 's3', workspacePath: '/workspace/alpha', archived: false });
    expect(result.structuredContent).toEqual({ conversationId: publicId('s3'), workspacePath: '/workspace/alpha', outcome: 'resumed' });
  });

  it.each(['open', 'metadata', 'cleanup'])('rolls back failed resume without success broadcasts: %s', async (failure) => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationRecords.resolveConversationPath.mockResolvedValue('/conversations/s3.jsonl');
    mocks.conversationMetadataStore.isArchived.mockReturnValue(true);
    const slot = { session: { sessionFile: '/conversations/s3.jsonl' }, workspacePath: '/workspace/alpha' };
    mocks.conversationManager.getConversation.mockReturnValueOnce(undefined).mockReturnValue(slot);
    const original = new Error(failure === 'open' ? 'open failed after publication' : 'metadata failed');
    if (failure === 'open') {
      mocks.conversationManager.openConversation.mockRejectedValue(original);
    } else {
      mocks.conversationManager.openConversation.mockResolvedValue('s3');
      mocks.conversationMetadataStore.setArchived.mockRejectedValue(original);
    }
    const cleanup = new Error('cleanup failed');
    if (failure === 'cleanup') {
      mocks.conversationManager.closeConversation.mockRejectedValue(cleanup);
    }
    const broadcast = vi.fn();
    mocks.server.clientRegistry.set('client', { sendToClient: broadcast });
    const tool = toolNamed(await registeredManagerTools(), 'pimote_resume_conversation');
    const operation = tool.execute('call', { conversationId: 's3' }, undefined, undefined, {});
    if (failure === 'cleanup') {
      await expect(operation).rejects.toMatchObject({ errors: [original, cleanup] });
    } else {
      await expect(operation).rejects.toBe(original);
    }
    expect(mocks.conversationManager.closeConversation).toHaveBeenCalledWith('s3');
    expect(mocks.conversationMetadataStore.setArchived).not.toHaveBeenCalledWith('/conversations/s3.jsonl', true);
    expect(broadcast).not.toHaveBeenCalled();
  });

  async function installFixtureHarness() {
    mocks.extensionDirectory = await mkdtemp(join(testStateDir, 'extensions-'));
    await writeFile(
      join(mocks.extensionDirectory, 'fixture.mjs'),
      `export default ({ conversations }) => conversations.registerHarness({
        id: 'fixture', label: 'Fixture', supportsDefaultModel: true,
        async open() { throw new Error('Only the external conversation service opens conversations'); },
      });`,
    );
  }

  it('routes manager actions on external conversations through the external conversation service', async () => {
    await installFixtureHarness();
    const conversationId = 'external-fixture';
    const workspacePath = alphaWorkspace.path;
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);
    mocks.conversationRecords.listConversationRecords.mockResolvedValue([]);
    const external = {
      has: (id: string) => id === conversationId,
      getSummary: (id: string) => (id === conversationId ? { id, cwd: workspacePath, harnessId: 'fixture' } : undefined),
      getAllConversations: () => [],
      listDiskConversations: () => [
        {
          id: conversationId,
          harnessId: 'fixture',
          harnessLabel: 'Fixture',
          name: 'External test',
          firstMessage: 'Hello',
          created: '2026-02-01',
          modified: '2026-02-01',
          messageCount: 1,
          archived: false,
        },
      ],
      openConversation: vi.fn(async () => conversationId),
      archiveConversation: async () => ({ conversationId, outcome: 'archived' }),
      resumeConversation: async () => ({ conversationId, workspacePath, outcome: 'resumed' }),
      unarchiveConversation: async () => ({ conversationId, workspacePath, changed: true }),
    };
    mocks.createServer.mockResolvedValue({ ...mocks.server, externalConversationManagement: external });
    const tools = await registeredManagerTools();
    const call = (name: string, args: Record<string, string | Array<string>>) => toolNamed(tools, name).execute('call', args, undefined, undefined, {});
    const found = await call('pimote_find_conversations', { query: 'External test' });
    const id = publicId(conversationId);
    expect(found.structuredContent).toMatchObject({ conversations: [expect.objectContaining({ id, harnessId: 'fixture' })] });
    expect((await call('pimote_start_conversation', { workspacePath, harnessId: 'fixture' })).structuredContent).toMatchObject({ conversationId: id });
    expect(external.openConversation).toHaveBeenCalledWith(workspacePath, undefined, 'fixture', undefined, {
      harnessId: 'fixture',
      provider: 'fixture',
      modelId: HARNESS_DEFAULT_MODEL_ID,
    });
    expect((await call('pimote_archive_conversations', { conversationIds: [id] })).structuredContent).toMatchObject({ results: [{ conversationId: id, outcome: 'archived' }] });
    expect((await call('pimote_unarchive_conversation', { conversationId: id })).structuredContent).toMatchObject({ conversationId: id, changed: true });
    expect((await call('pimote_resume_conversation', { conversationId: id })).structuredContent).toMatchObject({ conversationId: id, outcome: 'resumed' });
    expect(mocks.conversationManager.openConversation).not.toHaveBeenCalled();
    expect(mocks.conversationMetadataStore.setArchived).not.toHaveBeenCalled();
  });

  it('schedules a fresh external conversation and reopens the draft on the same harness when the source is archived', async ({ onTestFinished }) => {
    await installFixtureHarness();
    mocks.loadConfig.mockResolvedValueOnce({ ...mocks.config, defaultModel: { harnessId: 'fixture', modelId: HARNESS_DEFAULT_MODEL_ID } });
    const directory = await mkdtemp(join(testStateDir, 'follow-up-'));
    const { UserProfiles } = await vi.importActual<typeof UserProfilesModule>('./user-profiles.js');
    const profiles = new UserProfiles(join(testStateDir, 'follow-up-profiles.json'));
    mocks.UserProfiles.mockImplementationOnce(function () {
      return profiles;
    });
    const prompts: Array<string> = [];
    const conversations = await ExternalConversations.load({
      directory,
      harnesses: () => [
        {
          id: 'fixture',
          label: 'Fixture',
          supportsDefaultModel: true,
          open: async ({ externalId = randomUUID() }) => ({
            externalId,
            async prompt(text) {
              prompts.push(text);
              return 'completed';
            },
            async cancel() {},
            async dispose() {},
          }),
        },
      ],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    });
    onTestFinished(() => conversations.shutdown());
    const management = createExternalConversationManagement(conversations, {
      prepare: async () => {},
      opened: async () => {},
      archived: async (id) => {
        await profiles.unlinkAll(id, 'archive');
      },
    });
    mocks.createServer.mockResolvedValue({ ...mocks.server, externalConversationManagement: management });
    const tools = await registeredManagerTools();
    const source = await conversations.create(alphaWorkspace.path, 'fixture');
    const username = 'Alice';
    await profiles.link(username, { conversationId: source.id, workspacePath: alphaWorkspace.path });
    const scheduled = await toolNamed(tools, 'pimote_schedule_follow_up').execute('schedule', { username, conversationId: publicId(source.id), message: 'Check the result' });
    const next = profiles.get(username).find(({ conversationId }) => conversationId !== source.id)!;
    expect(scheduled.structuredContent).toEqual({ conversationId: publicId(next.conversationId) });
    expect(conversations.getSummary(next.conversationId)).toMatchObject({ harnessId: 'fixture', messageCount: 0 });
    await conversations.close(next.conversationId);
    expect(prompts).toEqual([]);
    await toolNamed(tools, 'pimote_archive_conversations').execute('archive', { username, conversationIds: [publicId(source.id)] });
    await expect.poll(() => prompts).toEqual(['Check the result']);
    expect(conversations.getSummary(source.id)?.archived).toBe(true);
    expect(conversations.getLive(next.conversationId)?.harnessId).toBe('fixture');
    expect(mocks.conversationManager.openConversation).not.toHaveBeenCalled();
  });

  it('returns already_open without reopening an unarchived live conversation', async () => {
    const slot = {
      session: { sessionFile: '/conversations/s4.jsonl', sessionName: 'live', messages: [] },
      workspacePath: '/workspace/alpha',
      slotState: { status: 'idle', needsAttention: false },
    };
    mocks.conversationManager.getConversation.mockReturnValue(slot);
    mocks.conversationMetadataStore.isArchived.mockReturnValue(false);

    const result = await toolNamed(await registeredManagerTools(), 'pimote_resume_conversation').execute('call-1', { conversationId: 's4' }, undefined, undefined, {});

    expect(mocks.conversationManager.openConversation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ conversationId: publicId('s4'), workspacePath: '/workspace/alpha', outcome: 'already_open' });
  });

  it('reports not_found for resume without touching metadata or opening a runtime', async () => {
    mocks.workspaceRegistry.list.mockResolvedValue([alphaWorkspace]);

    const result = await toolNamed(await registeredManagerTools(), 'pimote_resume_conversation').execute('call-1', { conversationId: 'ghost' }, undefined, undefined, {});

    expect(mocks.conversationMetadataStore.setArchived).not.toHaveBeenCalled();
    expect(mocks.conversationManager.openConversation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ conversationId: publicId('ghost'), outcome: 'not_found' });
  });

  it('passes the canonical managerRoot to the conversation manager without scanning it', async () => {
    await main({ portOverride: 4321 });

    const config = mocks.conversationManagerCreate.mock.calls[0][0];
    expect(mocks.realpath).toHaveBeenCalledWith('/srv/manager-home');
    expect(config.managerRoot).toBe('/srv/manager-home');
    expect(mocks.scanWorkspaceModel).toHaveBeenCalledWith({ roots: ['/workspace'], onWarning: expect.any(Function) });
  });
});

describe('main — manager-root boot guard (review finding 1)', () => {
  let processOn: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMocks();
    processOn = vi.spyOn(process, 'on').mockImplementation(() => process);
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    processOn.mockRestore();
    log.mockRestore();
    warn.mockRestore();
  });

  it('refuses to boot when the manager root is or contains the home directory, and never seeds', async () => {
    mocks.loadConfig.mockResolvedValueOnce({ ...mocks.config, managerRoot: homedir() });

    await expect(main({ portOverride: 4321 })).rejects.toThrow(/must not be or contain the home directory/);
    expect(mocks.seedManagerRoot).not.toHaveBeenCalled();
  });

  it('boots when the manager root is nested inside a scan root', async () => {
    mocks.loadConfig.mockResolvedValueOnce({ ...mocks.config, managerRoot: '/workspace/manager' });

    await main({ portOverride: 4321 });

    expect(mocks.seedManagerRoot).toHaveBeenCalledWith('/workspace/manager');
  });

  it('boots when the manager root equals a scan root', async () => {
    mocks.loadConfig.mockResolvedValueOnce({ ...mocks.config, managerRoot: '/workspace' });

    await main({ portOverride: 4321 });

    expect(mocks.seedManagerRoot).toHaveBeenCalledWith('/workspace');
  });

  it('creates the manager root before canonicalizing and seeding it', async () => {
    await main({ portOverride: 4321 });

    expect(mocks.mkdir).toHaveBeenCalledWith('/srv/manager-home', { recursive: true });
    expect(mocks.mkdir.mock.invocationCallOrder[0]).toBeLessThan(mocks.realpath.mock.invocationCallOrder[0]);
    expect(mocks.seedManagerRoot).toHaveBeenCalledWith('/srv/manager-home');
  });
});
