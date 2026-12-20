import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import type { PimoteCommand, PimoteEvent, PimoteResponse } from '../../../shared/dist/index.js';
import type { CatalogRead } from './catalog.js';

export type Read = CatalogRead | { type: 'get_rotation' } | { type: 'list_repos' } | { type: 'list_workspace_parents' };
export const watchSchema = T.Object(
  {
    watch: T.String(),
    origin: T.String(),
    clientId: T.String(),
    user: T.String(),
    invites: T.Boolean(),
    path: T.Array(T.String(), { minItems: 2, maxItems: 128 }),
    resume: T.Array(T.Object({ sessionId: T.String(), windowed: T.Boolean() })),
  },
  { additionalProperties: false },
);
export type Watch = Static<typeof watchSchema>;
export type Query = { watch: string; read: Read };
export type Notice = { event: string } | { status: 'ready' | 'active' | 'closed' };
export type Notify = (notice: Notice) => void;
export type Subscription = { read: (read: Read) => Promise<Reply>; close: () => void };

/** Empty for this server, otherwise the persistent server UUID. */
export type Origin = string;
export type Reply = Omit<PimoteResponse, 'id'>;
export type Request = (origin: Origin, command: PimoteCommand) => Promise<Reply>;
export type Send = (event: PimoteEvent) => void;
