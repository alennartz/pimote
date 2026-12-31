import type {
  AppInfo,
  AppsChangedEvent,
  AppsSyncState,
  ListAppsResponseData,
  PimoteCommand,
  PimoteResponse,
  RegisterAppResponseData,
  RegisterAppCommand,
  RemoveAppResponseData,
  ResyncAppsResponseData,
  UpdateAppCommand,
  UpdateAppResponseData,
} from '@pimote/shared';
import { connection } from './connection.svelte.js';

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAppInfo(value: unknown): value is AppInfo {
  return (
    isObject(value) &&
    'slug' in value &&
    typeof value.slug === 'string' &&
    'title' in value &&
    typeof value.title === 'string' &&
    'target' in value &&
    typeof value.target === 'string' &&
    'url' in value &&
    typeof value.url === 'string' &&
    'createdAt' in value &&
    typeof value.createdAt === 'string' &&
    'updatedAt' in value &&
    typeof value.updatedAt === 'string' &&
    (!('description' in value) || value.description === undefined || typeof value.description === 'string') &&
    (!('icon' in value) || value.icon === undefined || typeof value.icon === 'string') &&
    (!('createdByConversationId' in value) || value.createdByConversationId === undefined || typeof value.createdByConversationId === 'string') &&
    (!('workspacePath' in value) || value.workspacePath === undefined || typeof value.workspacePath === 'string')
  );
}

function isAppsSync(value: unknown): value is AppsSyncState {
  return (
    isObject(value) &&
    'status' in value &&
    (value.status === 'synced' || value.status === 'error') &&
    (!('lastSyncedAt' in value) || value.lastSyncedAt === undefined || typeof value.lastSyncedAt === 'string') &&
    (!('error' in value) || value.error === undefined || typeof value.error === 'string')
  );
}

function isAppListData(data: unknown): data is ListAppsResponseData {
  return isObject(data) && 'apps' in data && Array.isArray(data.apps) && data.apps.every(isAppInfo) && 'sync' in data && isAppsSync(data.sync);
}

function isAppMutationData<T extends { app: AppInfo; sync: AppsSyncState }>(data: unknown): data is T {
  return isObject(data) && 'app' in data && isAppInfo(data.app) && 'sync' in data && isAppsSync(data.sync);
}

function isRemoveAppData(data: unknown): data is RemoveAppResponseData {
  return isObject(data) && 'removed' in data && typeof data.removed === 'boolean' && 'sync' in data && isAppsSync(data.sync);
}

function isResyncAppsData(data: unknown): data is ResyncAppsResponseData {
  return isObject(data) && 'sync' in data && isAppsSync(data.sync);
}

export interface AppsTransport {
  send(command: PimoteCommand): Promise<PimoteResponse>;
}

export interface RegisterAppFormInput {
  slug: string;
  title: string;
  target: string;
  description?: string;
  icon?: string;
  overwrite?: boolean;
}

export interface UpdateAppFormInput {
  slug: string;
  title?: string;
  description?: string;
  icon?: string;
  target?: string;
}

const DEFAULT_SYNC: AppsSyncState = { status: 'synced' };

export class AppsStore {
  apps = $state<Array<AppInfo>>([]);
  sync = $state<AppsSyncState>({ ...DEFAULT_SYNC });
  loaded = $state(false);
  loading = $state(false);
  resyncing = $state(false);
  error = $state<string | null>(null);

  private inflightLoad: Promise<void> | null = null;
  private eventVersion = 0;

  constructor(private readonly transport: AppsTransport) {}

  handleEvent(event: AppsChangedEvent): void {
    this.eventVersion++;
    this.apps = [...event.apps];
    this.sync = { ...event.sync };
    this.loaded = true;
    this.error = null;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    await this.reload();
  }

  async reload(): Promise<void> {
    if (this.inflightLoad) {
      return this.inflightLoad;
    }

    this.loading = true;
    this.error = null;
    const eventVersion = this.eventVersion;
    const load = (async () => {
      try {
        const response = await this.transport.send({ type: 'list_apps' });
        if (eventVersion !== this.eventVersion) {
          return;
        }
        if (!response.success || !isAppListData(response.data)) {
          this.error = response.error ?? 'Failed to load apps';
          return;
        }
        const data = response.data;
        this.apps = [...data.apps];
        this.sync = { ...data.sync };
        this.loaded = true;
      } catch (error) {
        if (eventVersion === this.eventVersion) {
          this.error = error instanceof Error ? error.message : String(error);
        }
      } finally {
        this.loading = false;
        this.inflightLoad = null;
      }
    })();

    this.inflightLoad = load;
    return load;
  }

  async register(input: RegisterAppFormInput): Promise<{ ok: true; app: AppInfo } | { ok: false; error: string }> {
    const request: RegisterAppCommand = { type: 'register_app', slug: input.slug, title: input.title, target: input.target };
    if (input.description !== undefined) {
      request.description = input.description;
    }
    if (input.icon !== undefined) {
      request.icon = input.icon;
    }
    if (input.overwrite !== undefined) {
      request.overwrite = input.overwrite;
    }
    const response = await this.transport.send(request);
    if (!response.success || !isAppMutationData<RegisterAppResponseData>(response.data)) {
      return { ok: false, error: response.error ?? 'Failed to register app' };
    }
    const data = response.data;
    this.sync = { ...data.sync };
    this.upsertLocal(data.app);
    return { ok: true, app: data.app };
  }

  async update(input: UpdateAppFormInput): Promise<{ ok: true; app: AppInfo } | { ok: false; error: string }> {
    const request: UpdateAppCommand = { type: 'update_app', slug: input.slug };
    if (input.title !== undefined) {
      request.title = input.title;
    }
    if (input.description !== undefined) {
      request.description = input.description;
    }
    if (input.icon !== undefined) {
      request.icon = input.icon;
    }
    if (input.target !== undefined) {
      request.target = input.target;
    }
    const response = await this.transport.send(request);
    if (!response.success || !isAppMutationData<UpdateAppResponseData>(response.data)) {
      return { ok: false, error: response.error ?? 'Failed to update app' };
    }
    const data = response.data;
    this.sync = { ...data.sync };
    this.upsertLocal(data.app);
    return { ok: true, app: data.app };
  }

  async remove(slug: string): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
    const response = await this.transport.send({
      type: 'remove_app',
      slug,
    });
    const data = response.data;
    if (!response.success || !isRemoveAppData(data)) {
      return { ok: false, error: response.error ?? 'Failed to remove app' };
    }
    this.sync = { ...data.sync };
    if (data.removed) {
      this.apps = this.apps.filter((app) => app.slug !== slug);
    }
    return { ok: true, removed: data.removed };
  }

  async resync(): Promise<{ ok: true; sync: AppsSyncState } | { ok: false; error: string }> {
    this.resyncing = true;
    try {
      const response = await this.transport.send({ type: 'resync_apps' });
      if (!response.success || !isResyncAppsData(response.data)) {
        return { ok: false, error: response.error ?? 'Failed to resync apps' };
      }
      const data = response.data;
      this.sync = { ...data.sync };
      return { ok: true, sync: data.sync };
    } finally {
      this.resyncing = false;
    }
  }

  reset(): void {
    this.eventVersion++;
    this.apps = [];
    this.sync = { ...DEFAULT_SYNC };
    this.loaded = false;
    this.loading = false;
    this.resyncing = false;
    this.error = null;
    this.inflightLoad = null;
  }

  private upsertLocal(app: AppInfo): void {
    const next = this.apps.filter((entry) => entry.slug !== app.slug);
    next.push(app);
    next.sort((a, b) => {
      const titleOrder = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
      return titleOrder !== 0 ? titleOrder : a.slug.localeCompare(b.slug);
    });
    this.apps = next;
  }
}

export const appsStore = new AppsStore({
  send: (command) => connection.send(command),
});

connection.onEvent((event) => {
  if (event.type === 'apps_changed') {
    appsStore.handleEvent(event);
  }
});
