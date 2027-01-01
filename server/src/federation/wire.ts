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
    shareManager: T.Optional(T.Boolean()),
    path: T.Array(T.String(), { minItems: 2, maxItems: 128 }),
    resume: T.Array(T.Object({ conversationId: T.String(), windowed: T.Boolean() })),
    protectedArchives: T.Optional(T.Array(T.String())),
  },
  { additionalProperties: false },
);
export type Watch = Static<typeof watchSchema>;
const text = T.String({ minLength: 1 });
export const interpreterIdSchema = T.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' });
export const queueWatchSchema = T.Object(
  {
    watch: text,
    origin: text,
    user: text,
    interpreterId: interpreterIdSchema,
    shareManager: T.Boolean(),
    path: T.Array(text, { minItems: 2, maxItems: 128 }),
  },
  { additionalProperties: false },
);
export type QueueWatch = Static<typeof queueWatchSchema>;
export type QueueNotice = { queueEvent: unknown } | { status: 'closed' };
export type QueueSubscription = { request: (command: unknown) => Promise<Reply>; close: () => void };
const sender = T.Object({ conversationId: text, conversationName: T.Optional(T.String()), workspacePath: text }, { additionalProperties: false });
export const dispatchSchema = T.Object(
  {
    id: text,
    path: T.Array(text, { minItems: 2, maxItems: 128 }),
    dispatch: T.Union([
      T.Object({ type: T.Literal('sendMessage'), conversationId: text, sender, message: text }, { additionalProperties: false }),
      T.Object({ type: T.Literal('askManager'), sender, message: text }, { additionalProperties: false }),
    ]),
  },
  { additionalProperties: false },
);
export type Dispatch = Static<typeof dispatchSchema>['dispatch'];
export type ReceiveDispatch = (request: Dispatch) => Promise<Reply>;
export type Query = { watch: string; read: Read } | { watch: string; command: unknown } | { path: ReadonlyArray<string>; dispatch: Dispatch };
export type Notice = { event: string } | { status: 'ready' | 'active' | 'closed' };
export type Notify = (notice: Notice) => void;
export type Subscription = { read: (read: Read) => Promise<Reply>; close: () => void };

/** Empty for this server, otherwise the persistent server UUID. */
export type Origin = string;
export type Reply = Omit<PimoteResponse, 'id'>;
export type Request = (origin: Origin, command: PimoteCommand) => Promise<Reply>;
export type Send = (event: PimoteEvent) => void;
