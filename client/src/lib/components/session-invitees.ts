import { connection } from '#lib/stores/connection.svelte.js';

export async function listSessionInvitees(sessionId: string): Promise<Array<string>> {
  const response = await connection.send({ type: 'list_session_invitees', sessionId });
  if (!response.success) {
    throw new Error(response.error || 'Could not load connected users.');
  }
  const data = response.data;
  if (!data || typeof data !== 'object' || !('users' in data) || !Array.isArray(data.users) || !data.users.every((user) => typeof user === 'string')) {
    throw new Error('Could not load connected users.');
  }
  return data.users;
}
