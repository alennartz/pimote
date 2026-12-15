import type { WorkspaceInfo } from '../../../shared/dist/index.js';
import type { JsonValue } from '../tool-result.js';
import { originOf, qualifyId, qualifyPath, unqualify } from './identity.js';
import { surfaceUrl } from './surfaces.js';
import type { Frame } from './wire.js';
import { qualifyWorkspace } from './workspaces.js';

const sessionFields = [
  'sessionId',
  'sessionIds',
  'sourceId',
  'rootSessionId',
  'selectedSessionId',
  'oldSessionId',
  'newSessionId',
  'childSessionId',
  'expectedSessionId',
  'savedSessionId',
] as const;
const ids = new Set<string>(sessionFields);
const opaque = new Set(['arguments', 'args', 'input', 'schema', 'toolInput']);

type JsonObject = Record<string, JsonValue>;
export function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsedObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonArray(value: JsonValue): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

function jsonObject(value: JsonValue): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function workspace(value: JsonObject): value is JsonObject & WorkspaceInfo {
  return typeof value.path === 'string' && typeof value.name === 'string' && typeof value.shortcutCount === 'number';
}

function identifiers(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((id) => typeof id === 'string');
}

/** Mutate only a freshly parsed wire copy. Tool arguments are opaque. */
export function fromOrigin(origin: string, raw: string, clientId: string, peerClientId: string): Frame {
  const frame: unknown = JSON.parse(raw);
  if (!parsedObject(frame)) {
    throw new Error('Invalid server envelope');
  }
  function translate(key: string, value: JsonValue): void {
    if (opaque.has(key)) {
      return;
    }
    if (jsonArray(value)) {
      for (const item of value) {
        translate(key, item);
      }
    }
    if (!jsonObject(value)) {
      return;
    }
    if (key === 'workspace' && workspace(value)) {
      Object.assign(value, qualifyWorkspace(origin, value));
      return;
    }
    for (const [child, entry] of Object.entries(value)) {
      if (typeof entry === 'string') {
        if (ids.has(child)) {
          value[child] = qualifyId(origin, entry);
        } else if (child === 'workspacePath' || child === 'cwd') {
          value[child] = qualifyPath(origin, entry);
        } else if ((child === 'clientId' || child === 'connectedClientId') && entry === peerClientId) {
          value[child] = clientId;
        } else {
          value[child] = surfaceUrl(origin, child, entry);
        }
      } else if ((child === 'sessionIds' || child === 'images') && identifiers(entry)) {
        value[child] = entry.map((item) => (child === 'sessionIds' ? qualifyId(origin, item) : surfaceUrl(origin, child, item)));
      } else {
        translate(child, entry);
      }
    }
  }
  if (origin) {
    translate('', frame);
  }
  return frame;
}

export function toOrigin(origin: string, command: Frame): Frame {
  if (!origin) {
    return command;
  }
  const native = { ...command };
  for (const key of ['sessionId', 'expectedSessionId', 'savedSessionId', 'childSessionId', 'workspacePath'] as const) {
    const value = command[key];
    if (typeof value === 'string') {
      native[key] = unqualify(origin, value);
    }
  }
  if (Array.isArray(command.sessionIds)) {
    native.sessionIds = command.sessionIds.map((id) => unqualify(origin, id));
  }
  for (const key of ['action', 'park'] as const) {
    const value = command[key];
    if (isFrame(value)) {
      native[key] = toOrigin(origin, value);
    }
  }
  if (isFileCommand(command) && typeof command.path === 'string') {
    native.path = unqualify(origin, command.path);
  }
  return native;
}

function isFileCommand(command: Frame) {
  return command.type === 'file_get' || command.type === 'file_put';
}

export function destination(command: Frame): string {
  if (isFileCommand(command)) {
    return originOf(command.path);
  }
  const refs = [command.sessionId, command.workspacePath, ...(Array.isArray(command.sessionIds) ? command.sessionIds : [])].filter((value) => value !== undefined);
  const origins = new Set(refs.map(originOf));
  if (origins.size > 1) {
    throw new Error('Choose sessions and workspaces on the same server');
  }
  return originOf(refs[0]);
}
