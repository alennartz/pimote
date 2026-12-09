export type AntigravityClientFrame = { type: 'prompt'; text: string } | { type: 'permission'; id: string; allow: boolean };

export type AntigravityServerFrame =
  | { type: 'ready'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; id: string; title?: string; status?: string }
  | { type: 'permission'; id: string; title: string; details: string }
  | { type: 'done'; reason: string }
  | { type: 'error'; message: string };
