import type { AppRouteReconciler } from './caddy-client.js';
import type { AppGatewayStore, AppStore } from './store.js';
import type { AppInfo, AppRouteEntry, AppsConfig, AppsSnapshot, AppsSyncState, CaddyGatewayConfig, PersistedAppRecord, RegisterAppInput, UpdateAppInput } from './types.js';
import {
  buildBlockedLocalPorts,
  renderAppHostname,
  renderPublicUrl,
  validateAppDescription,
  validateAppIcon,
  validateAppSlug,
  validateAppTarget,
  validateAppTitle,
} from './validation.js';

export interface AppServiceOptions {
  config?: AppsConfig;
  store: AppStore;
  gatewayStore: AppGatewayStore;
  createReconciler: (config: CaddyGatewayConfig) => AppRouteReconciler;
  now?: () => Date;
}

export type AppsChangeListener = (snapshot: AppsSnapshot) => void;

function sortAppInfos(apps: Array<AppInfo>): Array<AppInfo> {
  return apps.sort((a, b) => {
    const titleOrder = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
    if (titleOrder !== 0) {
      return titleOrder;
    }
    return a.slug.localeCompare(b.slug);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gatewayKey(config: CaddyGatewayConfig): string {
  return `${new URL(config.caddyAdminUrl).origin}\n${config.caddyServerName}`;
}

/** Process-global service owning durable App registrations, atomic persistence, and Caddy reconciliation. */
export class AppService {
  private config: AppsConfig | undefined;
  private pimotePort: number | undefined;
  private readonly store: AppStore;
  private readonly gatewayStore: AppGatewayStore;
  private readonly createReconciler: (config: CaddyGatewayConfig) => AppRouteReconciler;
  private blockedLocalPorts: ReadonlyMap<number, string> = new Map();
  private readonly now: () => Date;
  private enabled: boolean;
  private desiredEnabled: boolean;
  private gateways: Array<CaddyGatewayConfig> | undefined;
  private journalNeedsConfirmation = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryGeneration = 0;
  private retryFailures = 0;
  private stopped = false;
  private catalogReady = false;

  private readonly records = new Map<string, PersistedAppRecord>();
  private readonly unrecordedGateways = new Map<string, CaddyGatewayConfig>();
  private readonly listeners = new Set<AppsChangeListener>();
  private sync: AppsSyncState = { status: 'synced' };
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(options: AppServiceOptions) {
    this.config = options.config;
    this.store = options.store;
    this.gatewayStore = options.gatewayStore;
    this.createReconciler = options.createReconciler;
    this.enabled = Boolean(options.config);
    this.desiredEnabled = this.enabled;
    this.now = options.now ?? (() => new Date());
    if (options.config) {
      this.rememberUnrecordedGateway(options.config);
    }
  }

  isEnabled(): boolean {
    return this.enabled && this.desiredEnabled;
  }

  getBlockedLocalPorts(): ReadonlyMap<number, string> {
    return this.blockedLocalPorts;
  }

  /** Stop accepting mutations and remove App routes without changing the catalog. */
  disable(): Promise<AppsSnapshot> {
    this.desiredEnabled = false;
    return this.enqueue(async () => {
      this.enabled = false;
      await this.reconcileCurrentRoutes();
      this.emitChange();
      return this.snapshot();
    });
  }

  /** Apply updated Apps gateway configuration, re-validate persisted records, and reconcile Caddy. */
  async reconfigure(config: AppsConfig): Promise<AppsSnapshot> {
    this.desiredEnabled = true;
    return this.enqueue(() => {
      if (this.pimotePort === undefined) {
        throw new Error('Apps service has not been initialized');
      }
      this.rememberUnrecordedGateway(config);
      this.config = config;
      this.blockedLocalPorts = buildBlockedLocalPorts(config, this.pimotePort);
      this.enabled = true;
      return this.loadPersistedApps(true);
    });
  }

  private assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new Error('Apps gateway is not configured');
    }
  }

  private assertCatalogReady(): void {
    if (!this.catalogReady) {
      throw new Error('Apps catalog is unavailable');
    }
  }

  /** Load persisted Apps and reconcile Caddy. Never throws on Caddy outage so Pimote boots cleanly. */
  async initialize(pimotePort: number): Promise<AppsSnapshot> {
    return this.enqueue(async () => {
      this.pimotePort = pimotePort;
      if (this.config) {
        this.blockedLocalPorts = buildBlockedLocalPorts(this.config, pimotePort);
        return this.loadPersistedApps(false);
      }
      await this.reconcileCurrentRoutes();
      return this.snapshot();
    });
  }

  stop(): void {
    this.stopped = true;
    this.cancelRetry();
  }

  private async loadPersistedApps(notify: boolean): Promise<AppsSnapshot> {
    this.catalogReady = false;
    await this.reconcileCurrentRoutes();
    if (notify) {
      this.emitChange();
    }
    return this.snapshot();
  }

  private async readPersistedApps(): Promise<void> {
    const file = await this.store.read();
    this.records.clear();
    for (const record of file.apps) {
      try {
        const slug = validateAppSlug(record.slug);
        const title = validateAppTitle(record.title);
        const description = validateAppDescription(record.description);
        const icon = validateAppIcon(record.icon, { blockedLocalPorts: this.blockedLocalPorts });
        const target = validateAppTarget(record.target, { blockedLocalPorts: this.blockedLocalPorts });
        const validated: PersistedAppRecord = {
          slug,
          title,
          target,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        };
        if (description !== undefined) {
          validated.description = description;
        }
        if (icon !== undefined) {
          validated.icon = icon;
        }
        if (record.createdBySessionId !== undefined) {
          validated.createdBySessionId = record.createdBySessionId;
        }
        if (record.workspacePath !== undefined) {
          validated.workspacePath = record.workspacePath;
        }
        this.records.set(slug, validated);
      } catch (error) {
        console.warn(`[apps] Skipping invalid persisted app ${JSON.stringify(record.slug)}: ${errorMessage(error)}`);
      }
    }
  }

  list(): Array<AppInfo> {
    const list: Array<AppInfo> = [];
    for (const record of this.records.values()) {
      list.push(this.toAppInfo(record));
    }
    return sortAppInfos(list);
  }

  get(slug: string): AppInfo | undefined {
    const record = this.records.get(slug);
    return record ? this.toAppInfo(record) : undefined;
  }

  syncState(): AppsSyncState {
    return { ...this.sync };
  }

  snapshot(): AppsSnapshot {
    return {
      apps: this.list(),
      sync: this.syncState(),
    };
  }

  onChange(listener: AppsChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  register(input: RegisterAppInput): Promise<{ app: AppInfo; sync: AppsSyncState }> {
    return this.enqueue(async () => {
      this.assertEnabled();
      this.assertCatalogReady();
      const slug = validateAppSlug(input.slug);
      const title = validateAppTitle(input.title);
      const description = validateAppDescription(input.description);
      const icon = validateAppIcon(input.icon, { blockedLocalPorts: this.blockedLocalPorts });
      const target = validateAppTarget(input.target, { blockedLocalPorts: this.blockedLocalPorts });

      const existing = this.records.get(slug);
      if (existing && !input.overwrite) {
        throw new Error(`App slug "${slug}" is already registered. Pass overwrite=true to replace it or choose a different slug.`);
      }

      const timestamp = this.now().toISOString();
      const record: PersistedAppRecord = {
        slug,
        title,
        target,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      if (description !== undefined) {
        record.description = description;
      }
      if (icon !== undefined) {
        record.icon = icon;
      }
      if (input.createdBySessionId !== undefined) {
        record.createdBySessionId = input.createdBySessionId;
      } else if (existing?.createdBySessionId !== undefined) {
        record.createdBySessionId = existing.createdBySessionId;
      }
      if (input.workspacePath !== undefined) {
        record.workspacePath = input.workspacePath;
      } else if (existing?.workspacePath !== undefined) {
        record.workspacePath = existing.workspacePath;
      }

      const nextRecords = new Map(this.records);
      nextRecords.set(slug, record);
      await this.persistMap(nextRecords);
      this.records.set(slug, record);

      await this.reconcileCurrentRoutes();
      this.emitChange();

      return { app: this.toAppInfo(record), sync: this.syncState() };
    });
  }

  update(input: UpdateAppInput): Promise<{ app: AppInfo; sync: AppsSyncState }> {
    return this.enqueue(async () => {
      this.assertEnabled();
      this.assertCatalogReady();
      const slug = validateAppSlug(input.slug);
      const existing = this.records.get(slug);
      if (!existing) {
        throw new Error(`App not found: "${slug}"`);
      }

      const title = input.title !== undefined ? validateAppTitle(input.title) : existing.title;
      const description = input.description !== undefined ? validateAppDescription(input.description) : existing.description;
      const icon = input.icon !== undefined ? validateAppIcon(input.icon, { blockedLocalPorts: this.blockedLocalPorts }) : existing.icon;
      const target = input.target !== undefined ? validateAppTarget(input.target, { blockedLocalPorts: this.blockedLocalPorts }) : existing.target;

      const updated: PersistedAppRecord = { ...existing, title };
      if (description !== undefined) {
        updated.description = description;
      }
      if (icon !== undefined) {
        updated.icon = icon;
      }
      updated.target = target;
      updated.updatedAt = this.now().toISOString();
      if (description === undefined) {
        delete updated.description;
      }
      if (icon === undefined) {
        delete updated.icon;
      }

      const nextRecords = new Map(this.records);
      nextRecords.set(slug, updated);
      await this.persistMap(nextRecords);
      this.records.set(slug, updated);

      await this.reconcileCurrentRoutes();
      this.emitChange();

      return { app: this.toAppInfo(updated), sync: this.syncState() };
    });
  }

  remove(rawSlug: string): Promise<{ removed: boolean; sync: AppsSyncState }> {
    return this.enqueue(async () => {
      this.assertEnabled();
      this.assertCatalogReady();
      const slug = validateAppSlug(rawSlug);
      if (!this.records.has(slug)) {
        return { removed: false, sync: this.syncState() };
      }

      const nextRecords = new Map(this.records);
      nextRecords.delete(slug);
      await this.persistMap(nextRecords);
      this.records.delete(slug);

      await this.reconcileCurrentRoutes();
      this.emitChange();

      return { removed: true, sync: this.syncState() };
    });
  }

  resync(): Promise<{ sync: AppsSyncState }> {
    return this.enqueue(async () => {
      this.assertEnabled();
      await this.reconcileCurrentRoutes();
      this.emitChange();
      return { sync: this.syncState() };
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue;
    const current = previous.catch(() => undefined).then(operation);
    this.mutationQueue = current.catch(() => undefined);
    return current;
  }

  private async persistMap(map: ReadonlyMap<string, PersistedAppRecord>): Promise<void> {
    const apps = [...map.values()].sort((a, b) => a.slug.localeCompare(b.slug));
    await this.store.write({ version: 1, apps });
  }

  private rememberUnrecordedGateway(config: CaddyGatewayConfig): void {
    const gateway = { caddyAdminUrl: config.caddyAdminUrl, caddyListen: config.caddyListen, caddyServerName: config.caddyServerName };
    this.unrecordedGateways.set(gatewayKey(gateway), gateway);
  }

  private async closeUnrecordedGateways(): Promise<Array<string>> {
    const failures: Array<string> = [];
    for (const gateway of this.unrecordedGateways.values()) {
      try {
        await this.createReconciler(gateway).closeServer();
      } catch (error) {
        failures.push(`Unable to close ${gateway.caddyServerName} at ${gateway.caddyAdminUrl}: ${errorMessage(error)}`);
      }
    }
    return failures;
  }

  private async readGateways(): Promise<Array<CaddyGatewayConfig>> {
    try {
      return await this.gatewayStore.read();
    } catch (error) {
      const failures = this.isEnabled() ? [] : await this.closeUnrecordedGateways();
      const detail = failures.length > 0 ? `. ${failures.join('. ')}` : '';
      throw new Error(`Unable to read Apps gateway identities. Cleanup cannot be guaranteed after restart: ${errorMessage(error)}${detail}`, { cause: error });
    }
  }

  private async failGatewayWrite(error: unknown, gateways: ReadonlyArray<CaddyGatewayConfig>, description: string): Promise<never> {
    this.gateways = undefined;
    this.journalNeedsConfirmation = true;
    for (const gateway of gateways) {
      this.unrecordedGateways.set(gatewayKey(gateway), gateway);
    }
    const failures = this.isEnabled() ? [] : await this.closeUnrecordedGateways();
    const detail = failures.length > 0 ? `. ${failures.join('. ')}` : '';
    throw new Error(`${description}. Cleanup cannot be guaranteed after restart: ${errorMessage(error)}${detail}`, { cause: error });
  }

  private async reconcileCurrentRoutes(): Promise<void> {
    this.cancelRetry();
    const config = this.isEnabled() ? this.config : undefined;
    try {
      let gateways = this.gateways ?? (await this.readGateways());
      this.gateways = gateways;
      if (this.journalNeedsConfirmation) {
        const merged = new Map(gateways.map((gateway) => [gatewayKey(gateway), gateway]));
        for (const [key, gateway] of this.unrecordedGateways) {
          if (!merged.has(key)) {
            merged.set(key, gateway);
          }
        }
        const confirmed = [...merged.values()];
        try {
          await this.gatewayStore.write(confirmed);
        } catch (error) {
          return await this.failGatewayWrite(error, confirmed, 'Unable to confirm Apps gateway identities');
        }
        gateways = confirmed;
        this.gateways = gateways;
        this.journalNeedsConfirmation = false;
      }
      const activeKey = config ? gatewayKey(config) : undefined;
      const failures: Array<Error> = [];
      for (const [key, gateway] of this.unrecordedGateways) {
        if (gateways.some((item) => gatewayKey(item) === key)) {
          this.unrecordedGateways.delete(key);
          continue;
        }
        try {
          const next = [...gateways, gateway];
          await this.gatewayStore.write(next);
          gateways = next;
          this.gateways = gateways;
          this.unrecordedGateways.delete(key);
        } catch (error) {
          return await this.failGatewayWrite(error, [...gateways, gateway], `Unable to record Caddy server ${gateway.caddyServerName} at ${gateway.caddyAdminUrl}`);
        }
      }
      const knownGateways = new Map(gateways.map((gateway) => [gatewayKey(gateway), gateway]));
      for (const [key, gateway] of this.unrecordedGateways) {
        knownGateways.set(key, gateway);
      }
      for (const [key, gateway] of knownGateways) {
        if (key === activeKey) {
          continue;
        }
        let closed = false;
        try {
          await this.createReconciler(gateway).closeServer();
          closed = true;
          const remaining = gateways.filter((item) => gatewayKey(item) !== key);
          await this.gatewayStore.write(remaining);
          gateways = remaining;
          this.gateways = gateways;
          this.unrecordedGateways.delete(key);
        } catch (error) {
          if (closed) {
            return await this.failGatewayWrite(
              error,
              [...knownGateways.values()],
              `Unable to record closure of Caddy server ${gateway.caddyServerName} at ${gateway.caddyAdminUrl}`,
            );
          }
          const persistenceWarning = this.unrecordedGateways.has(key) ? '. Its identity is not confirmed in the journal, so cleanup cannot be guaranteed after restart' : '';
          failures.push(
            new Error(`Unable to close Caddy server ${gateway.caddyServerName} at ${gateway.caddyAdminUrl}: ${errorMessage(error)}${persistenceWarning}`, { cause: error }),
          );
        }
      }
      if (config && this.isEnabled() && this.config === config && !this.catalogReady) {
        try {
          await this.readPersistedApps();
          this.catalogReady = true;
        } catch (error) {
          failures.push(new Error(`Unable to read Apps catalog: ${errorMessage(error)}`, { cause: error }));
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, failures.map(errorMessage).join('. '));
      }

      if (config && this.isEnabled() && this.config === config) {
        const routes: Array<AppRouteEntry> = [...this.records.values()].map((record) => ({
          slug: record.slug,
          hostname: renderAppHostname(config.publicUrlTemplate, record.slug),
          target: record.target,
        }));
        await this.createReconciler(config).reconcile(routes);
      }
      if (this.retryFailures > 0) {
        console.log('[apps] Reconciliation recovered');
      }
      this.retryFailures = 0;
      this.sync = { status: 'synced', lastSyncedAt: this.now().toISOString() };
    } catch (error) {
      const message = errorMessage(error);
      console.warn(`[apps] Reconciliation failed. Existing App routes can still be reachable: ${message}`);
      const sync: AppsSyncState = { status: 'error' };
      if (this.sync.lastSyncedAt !== undefined) {
        sync.lastSyncedAt = this.sync.lastSyncedAt;
      }
      sync.error = message;
      this.sync = sync;
      this.scheduleRetry();
    }
  }

  private cancelRetry(): void {
    this.retryGeneration++;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private scheduleRetry(): void {
    if (this.stopped) {
      return;
    }
    const delay = Math.min(1000 * 2 ** this.retryFailures, 60_000);
    this.retryFailures = Math.min(this.retryFailures + 1, 6);
    const generation = ++this.retryGeneration;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.enqueue(async () => {
        if (this.stopped || generation !== this.retryGeneration) {
          return;
        }
        await this.reconcileCurrentRoutes();
        this.emitChange();
      }).catch((error: unknown) => {
        console.warn(`[apps] Caddy retry failed: ${errorMessage(error)}`);
        this.scheduleRetry();
      });
    }, delay);
    this.retryTimer.unref();
  }

  private toAppInfo(record: PersistedAppRecord): AppInfo {
    if (!this.config) {
      throw new Error('Apps gateway is not configured');
    }
    const info: AppInfo = {
      slug: record.slug,
      title: record.title,
      target: record.target,
      url: renderPublicUrl(this.config.publicUrlTemplate, record.slug),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
    if (record.description !== undefined) {
      info.description = record.description;
    }
    if (record.icon !== undefined) {
      info.icon = record.icon;
    }
    if (record.createdBySessionId !== undefined) {
      info.createdBySessionId = record.createdBySessionId;
    }
    if (record.workspacePath !== undefined) {
      info.workspacePath = record.workspacePath;
    }
    return info;
  }

  private emitChange(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch (error) {
        console.error('[apps] Change listener threw:', error);
      }
    }
  }
}
