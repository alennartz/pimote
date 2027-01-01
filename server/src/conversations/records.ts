import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue } from 'node:sqlite';
import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import type { TeamInfo, TeamPost } from '../../../shared/dist/index.js';
import { isAgentConversationId } from '../agents/id.js';

const strings = T.Array(T.String());
const member = T.Object({
  kind: T.Union([T.Literal('agent'), T.Literal('human')]),
  id: T.String(),
  handle: T.String(),
  name: T.String(),
  workspacePath: T.Optional(T.String()),
  description: T.Optional(T.String()),
  workspaces: T.Optional(strings),
});
const relay = T.Object({
  id: T.String(),
  conversationId: T.String(),
  recipient: member,
  source: T.Object({ id: T.String(), author: T.String(), message: T.String(), timestamp: T.Optional(T.Number()) }),
  sender: T.Optional(T.String()),
});
export type GuestRelay = Static<typeof relay>;

const team = T.Object({
  id: T.String(),
  revision: T.Optional(T.Integer({ minimum: 0 })),
  name: T.String(),
  workspacePath: T.String(),
  members: T.Array(member),
  workspaces: strings,
});
const post = T.Object({ id: T.String(), timestamp: T.Number(), author: member, message: T.String(), mentions: T.Array(member), implicit: T.Optional(T.Literal(true)) });

function readTeam(row: Record<string, SQLOutputValue>): TeamInfo {
  const data = Value.Decode(team, JSON.parse(String(row.data)));
  return { ...data, revision: data.revision ?? 0 };
}

function readPost(row: Record<string, SQLOutputValue>): TeamPost {
  return { ...Value.Decode(post, JSON.parse(String(row.data))), sequence: Number(row.sequence) };
}

export class ConversationRecords {
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(stateDir, 'conversations.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS posts (
        team_id TEXT NOT NULL REFERENCES teams(id), sequence INTEGER NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY (team_id, sequence)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS board_entry ON posts(team_id, json_extract(data, '$.id'));
      CREATE INDEX IF NOT EXISTS board_addresses ON posts(team_id, json_extract(data, '$.author.id'), sequence DESC)
        WHERE json_extract(data, '$.author.kind') = 'human' AND json_array_length(data, '$.mentions') > 0 AND json_extract(data, '$.implicit') IS NULL;
      CREATE TABLE IF NOT EXISTS invitations (
        conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL, PRIMARY KEY (conversation_id, agent_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS guest_generations (
        conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL, generation INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, agent_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS relays (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS deliveries (
        conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL, cursor TEXT NOT NULL,
        PRIMARY KEY (conversation_id, agent_id)
      ) STRICT;
    `);
  }

  close(): void {
    this.db.close();
  }

  team(id: string): TeamInfo | undefined {
    const row = this.db.prepare('SELECT data FROM teams WHERE id = ?').get(id);
    return row && readTeam(row);
  }

  teams(): Array<TeamInfo> {
    return this.db.prepare('SELECT data FROM teams ORDER BY rowid').all().map(readTeam);
  }

  protected putTeam(value: TeamInfo, removed: Iterable<string>): void {
    this.transaction(() => {
      this.db.prepare('INSERT INTO teams VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').run(value.id, JSON.stringify(value));
      for (const agentId of removed) {
        this.revoke(value.id, agentId);
      }
    });
  }

  protected append(teamId: string, value: Omit<TeamPost, 'sequence'>): TeamPost {
    const row = this.db
      .prepare(
        `
      INSERT INTO posts SELECT ?, COALESCE(MAX(sequence), 0) + 1, ? FROM posts WHERE team_id = ?
      RETURNING sequence
    `,
      )
      .get(teamId, JSON.stringify(value), teamId);
    if (typeof row?.sequence !== 'number') {
      throw new Error('Could not append Team post.');
    }
    return { ...value, sequence: row.sequence };
  }

  protected lastAddress(teamId: string, user: string) {
    const row = this.db
      .prepare(
        `
      SELECT data, sequence FROM posts WHERE team_id = ? AND json_extract(data, '$.author.id') = ?
        AND json_extract(data, '$.author.kind') = 'human' AND json_array_length(data, '$.mentions') > 0 AND json_extract(data, '$.implicit') IS NULL
      ORDER BY sequence DESC LIMIT 1
    `,
      )
      .get(teamId, user);
    return row ? readPost(row).mentions : [];
  }

  posts(id: string, afterSequence = 0): Array<TeamPost> {
    return this.db.prepare('SELECT sequence, data FROM posts WHERE team_id = ? AND sequence > ? ORDER BY sequence').all(id, afterSequence).map(readPost);
  }

  postSequence(teamId: string, entryId: string): number {
    const row = this.db.prepare("SELECT sequence FROM posts WHERE team_id = ? AND json_extract(data, '$.id') = ?").get(teamId, entryId);
    if (!row) {
      throw new Error('Unknown Team post');
    }
    return Number(row.sequence);
  }

  postRange(teamId: string, first: number, last: number): Array<TeamPost> {
    return this.db.prepare('SELECT sequence, data FROM posts WHERE team_id = ? AND sequence BETWEEN ? AND ? ORDER BY sequence').all(teamId, first, last).map(readPost);
  }

  recentPosts(id: string, limit: number): Array<TeamPost> {
    return this.db.prepare('SELECT sequence, data FROM posts WHERE team_id = ? ORDER BY sequence DESC LIMIT ?').all(id, limit).reverse().map(readPost);
  }

  relays(): Array<GuestRelay> {
    return this.db
      .prepare('SELECT data FROM relays ORDER BY rowid')
      .all()
      .map((row) => Value.Decode(relay, JSON.parse(String(row.data))));
  }

  queueRelay(job: GuestRelay) {
    this.db.prepare('INSERT INTO relays VALUES (?,?)').run(job.id, JSON.stringify(job));
  }

  hasRelay(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM relays WHERE id=?').get(id);
  }

  finishRelay(id: string) {
    this.db.prepare('DELETE FROM relays WHERE id=?').run(id);
  }

  posted(teamId: string, entryId: string) {
    return !!this.db.prepare("SELECT 1 FROM posts WHERE team_id=? AND json_extract(data, '$.id')=?").get(teamId, entryId);
  }

  members(conversationId: string): Array<string> {
    // Invitations from older versions cannot grant guests access to a direct chat.
    if (isAgentConversationId(conversationId)) {
      return [];
    }
    return this.db
      .prepare('SELECT agent_id FROM invitations WHERE conversation_id = ? ORDER BY rowid')
      .all(conversationId)
      .map((row) => String(row.agent_id));
  }

  async invite(conversationId: string, ids: Array<string>): Promise<void> {
    this.db.prepare('INSERT OR IGNORE INTO invitations SELECT ?, value FROM json_each(?)').run(conversationId, JSON.stringify(ids));
  }

  guestGeneration(conversationId: string, agentId: string): number {
    const row = this.db.prepare('SELECT generation FROM guest_generations WHERE conversation_id = ? AND agent_id = ?').get(conversationId, agentId);
    return Number(row?.generation ?? 0);
  }

  assertOutsideTeams(agentId: string) {
    if (this.teams().some((team) => team.members.some((member) => member.kind === 'agent' && member.id === agentId))) {
      throw new Error('Remove the Agent from its Teams before deleting it.');
    }
  }

  retireAgent(agentId: string, moveHome: () => void) {
    this.transaction(() => {
      this.assertOutsideTeams(agentId);
      for (const row of this.db.prepare('SELECT conversation_id FROM invitations WHERE agent_id = ?').all(agentId)) {
        this.revoke(String(row.conversation_id), agentId);
      }
      moveHome();
    });
  }

  removeGuest(conversationId: string, agentId: string) {
    this.transaction(() => this.revoke(conversationId, agentId));
  }

  private revoke(conversationId: string, agentId: string) {
    // An unloaded Agent can miss both removal and reinvitation. Its old runs must still be cancelled.
    this.db.prepare('INSERT INTO guest_generations VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET generation = generation + 1').run(conversationId, agentId);
    this.db.prepare('DELETE FROM invitations WHERE conversation_id = ? AND agent_id = ?').run(conversationId, agentId);
    this.db.prepare('DELETE FROM deliveries WHERE conversation_id = ? AND agent_id = ?').run(conversationId, agentId);
    this.db.prepare("DELETE FROM relays WHERE json_extract(data, '$.conversationId') = ? AND json_extract(data, '$.recipient.id') = ?").run(conversationId, agentId);
  }

  private transaction(change: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      change();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  delivered(conversationId: string, agentId: string): string | undefined {
    const row = this.db.prepare('SELECT cursor FROM deliveries WHERE conversation_id = ? AND agent_id = ?').get(conversationId, agentId);
    return row && String(row.cursor);
  }

  async markDelivered(conversationId: string, agentId: string, cursor: string): Promise<void> {
    this.db.prepare('INSERT OR REPLACE INTO deliveries VALUES (?, ?, ?)').run(conversationId, agentId, cursor);
  }
}
