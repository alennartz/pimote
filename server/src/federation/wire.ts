import type { PimoteCommand, PimoteEvent, PimoteResponse } from '../../../shared/dist/index.js';
import type { CatalogRead } from './catalog.js';

export type Read = CatalogRead | { type: 'get_rotation' } | { type: 'list_repos' } | { type: 'list_workspace_parents' };
export type Address = { origin: string; clientId: string; user: string };
export type Query = Address & { via: Array<string>; read: Read };

/** Empty for this server, otherwise the persistent server UUID. */
export type Origin = string;
export type Reply = Omit<PimoteResponse, 'id'>;
export type Request = (origin: Origin, command: PimoteCommand) => Promise<Reply>;
export type Send = (event: PimoteEvent) => void;
