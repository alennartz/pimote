import { isPimoteTokenTotals } from '@pimote/shared';
import type { CommandInfo, FileGetResponseData, HandoffOrigin, WorkspaceInfo, SessionInfo, SessionMeta, PimoteUsageBreakdown, SessionChatSnapshot } from '@pimote/shared';

export function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isSessionChatSnapshot(value: unknown): value is SessionChatSnapshot {
  if (!isObject(value) || !('participants' in value) || !isStringArray(value.participants) || !('pending' in value) || !Array.isArray(value.pending)) {
    return false;
  }
  const kickoff = 'kickoff' in value ? value.kickoff : undefined;
  return (
    (!('typingUsers' in value) || value.typingUsers === undefined || isStringArray(value.typingUsers)) &&
    value.pending.every(
      (item) =>
        isObject(item) &&
        'submissionId' in item &&
        typeof item.submissionId === 'string' &&
        'username' in item &&
        typeof item.username === 'string' &&
        'message' in item &&
        typeof item.message === 'string' &&
        'delivery' in item &&
        (item.delivery === 'steer' || item.delivery === 'followUp') &&
        (!('images' in item) || item.images === undefined || isStringArray(item.images)),
    ) &&
    (kickoff === undefined ||
      (isObject(kickoff) &&
        'held' in kickoff &&
        typeof kickoff.held === 'boolean' &&
        'startedAtMs' in kickoff &&
        typeof kickoff.startedAtMs === 'number' &&
        Number.isFinite(kickoff.startedAtMs) &&
        'deadlineMs' in kickoff &&
        typeof kickoff.deadlineMs === 'number' &&
        Number.isFinite(kickoff.deadlineMs) &&
        (!('manualHeld' in kickoff) || kickoff.manualHeld === undefined || typeof kickoff.manualHeld === 'boolean') &&
        (!('heldBy' in kickoff) || kickoff.heldBy === undefined || typeof kickoff.heldBy === 'string') &&
        (!('autoHeld' in kickoff) || kickoff.autoHeld === undefined || typeof kickoff.autoHeld === 'boolean') &&
        (!('pausedAtMs' in kickoff) || kickoff.pausedAtMs === undefined || (typeof kickoff.pausedAtMs === 'number' && Number.isFinite(kickoff.pausedAtMs))) &&
        (!('error' in kickoff) || kickoff.error === undefined || typeof kickoff.error === 'string')))
  );
}

export function isFileGetData(data: unknown): data is FileGetResponseData {
  return (
    isObject(data) &&
    'path' in data &&
    typeof data.path === 'string' &&
    'exists' in data &&
    typeof data.exists === 'boolean' &&
    'content' in data &&
    typeof data.content === 'string'
  );
}

function isRepoInfo(value: unknown): value is NonNullable<WorkspaceInfo['repo']> {
  return (
    isObject(value) &&
    'path' in value &&
    typeof value.path === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'branch' in value &&
    (value.branch === null || typeof value.branch === 'string') &&
    'dirty' in value &&
    typeof value.dirty === 'boolean' &&
    'ahead' in value &&
    typeof value.ahead === 'number' &&
    'behind' in value &&
    typeof value.behind === 'number' &&
    (!('worktreePath' in value) || value.worktreePath === undefined || typeof value.worktreePath === 'string') &&
    (!('lastActivity' in value) || value.lastActivity === undefined || typeof value.lastActivity === 'number') &&
    (!('missing' in value) || value.missing === undefined || typeof value.missing === 'boolean') &&
    (!('tags' in value) || value.tags === undefined || (Array.isArray(value.tags) && value.tags.every((tag) => typeof tag === 'string')))
  );
}

function isWorkspaceMemberInfo(value: unknown): value is NonNullable<WorkspaceInfo['members']>[number] {
  return (
    isObject(value) &&
    'path' in value &&
    typeof value.path === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'nature' in value &&
    (value.nature === 'code' || value.nature === 'agent') &&
    'representation' in value &&
    (value.representation === 'symlink' || value.representation === 'worktree') &&
    (!('worktreePath' in value) || value.worktreePath === undefined || typeof value.worktreePath === 'string')
  );
}

function isHubInfo(value: unknown): value is NonNullable<WorkspaceInfo['hub']> {
  return isObject(value) && 'representation' in value && (value.representation === 'symlink' || value.representation === 'worktree');
}

function validDurableFlag(value: unknown): boolean {
  return isObject(value) && (!('durable' in value) || value.durable === undefined || value.durable === true);
}

function isAgentInfo(value: unknown): value is NonNullable<WorkspaceInfo['agent']> {
  return (
    isObject(value) &&
    (!('name' in value) || value.name === undefined || typeof value.name === 'string') &&
    (!('description' in value) || value.description === undefined || typeof value.description === 'string')
  );
}

export function isWorkspaceInfo(value: unknown): value is WorkspaceInfo {
  return (
    isObject(value) &&
    'path' in value &&
    typeof value.path === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'nature' in value &&
    (value.nature === 'code' || value.nature === 'agent') &&
    'shortcutCount' in value &&
    typeof value.shortcutCount === 'number' &&
    'favorite' in value &&
    typeof value.favorite === 'boolean' &&
    'archived' in value &&
    typeof value.archived === 'boolean' &&
    'tags' in value &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === 'string') &&
    'missing' in value &&
    typeof value.missing === 'boolean' &&
    'activeSessionCount' in value &&
    typeof value.activeSessionCount === 'number' &&
    (!('openSessionCount' in value) ||
      value.openSessionCount === undefined ||
      (typeof value.openSessionCount === 'number' && Number.isSafeInteger(value.openSessionCount) && value.openSessionCount >= 0)) &&
    (!('openUsers' in value) || value.openUsers === undefined || isStringArray(value.openUsers)) &&
    'externalProcessCount' in value &&
    typeof value.externalProcessCount === 'number' &&
    (!('agent' in value) || value.agent === undefined || isAgentInfo(value.agent)) &&
    (!('hub' in value) || value.hub === undefined || isHubInfo(value.hub)) &&
    (!('repos' in value) || value.repos === undefined || (Array.isArray(value.repos) && value.repos.every(isRepoInfo))) &&
    (!('members' in value) || value.members === undefined || (Array.isArray(value.members) && value.members.every(isWorkspaceMemberInfo))) &&
    (!('repo' in value) || value.repo === undefined || isRepoInfo(value.repo)) &&
    (!('userTags' in value) || value.userTags === undefined || (Array.isArray(value.userTags) && value.userTags.every((tag) => typeof tag === 'string'))) &&
    (!('lastActivity' in value) || value.lastActivity === undefined || typeof value.lastActivity === 'number') &&
    (!('matchedSessionIds' in value) ||
      value.matchedSessionIds === undefined ||
      (Array.isArray(value.matchedSessionIds) && value.matchedSessionIds.every((id) => typeof id === 'string')))
  );
}

export function isHandoffOrigin(value: unknown): value is HandoffOrigin {
  return (
    isObject(value) &&
    'sessionId' in value &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    (!('entryId' in value) || value.entryId === undefined || typeof value.entryId === 'string') &&
    (!('title' in value) || value.title === undefined || typeof value.title === 'string')
  );
}

export function isSessionInfo(value: unknown): value is SessionInfo {
  return (
    isObject(value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    'created' in value &&
    typeof value.created === 'string' &&
    'modified' in value &&
    typeof value.modified === 'string' &&
    'messageCount' in value &&
    typeof value.messageCount === 'number' &&
    validDurableFlag(value) &&
    (!('name' in value) || value.name === undefined || typeof value.name === 'string') &&
    (!('handedOffFrom' in value) || value.handedOffFrom === undefined || isHandoffOrigin(value.handedOffFrom)) &&
    (!('firstMessage' in value) || value.firstMessage === undefined || typeof value.firstMessage === 'string') &&
    (!('archived' in value) || value.archived === undefined || typeof value.archived === 'boolean') &&
    (!('openUsers' in value) || value.openUsers === undefined || isStringArray(value.openUsers)) &&
    (!('liveStatus' in value) || value.liveStatus === undefined || value.liveStatus === null || value.liveStatus === 'working' || value.liveStatus === 'idle') &&
    (!('cwd' in value) || value.cwd === undefined || typeof value.cwd === 'string')
  );
}

function isUsageBreakdown(value: unknown): value is PimoteUsageBreakdown {
  if (!isObject(value) || !('tokens' in value) || !isObject(value.tokens) || !('cost' in value) || !isObject(value.cost)) {
    return false;
  }
  return (
    'input' in value.tokens &&
    typeof value.tokens.input === 'number' &&
    'output' in value.tokens &&
    typeof value.tokens.output === 'number' &&
    'cacheRead' in value.tokens &&
    typeof value.tokens.cacheRead === 'number' &&
    'cacheWrite' in value.tokens &&
    typeof value.tokens.cacheWrite === 'number' &&
    'total' in value.tokens &&
    typeof value.tokens.total === 'number' &&
    'input' in value.cost &&
    typeof value.cost.input === 'number' &&
    'output' in value.cost &&
    typeof value.cost.output === 'number' &&
    'cacheRead' in value.cost &&
    typeof value.cost.cacheRead === 'number' &&
    'cacheWrite' in value.cost &&
    typeof value.cost.cacheWrite === 'number'
  );
}

export function isSessionMeta(value: unknown): value is SessionMeta {
  if (!isObject(value) || !('contextUsage' in value) || !('gitBranch' in value)) {
    return false;
  }
  const contextUsage = value.contextUsage;
  const validContextUsage =
    contextUsage === null ||
    (isObject(contextUsage) &&
      'percent' in contextUsage &&
      (contextUsage.percent === null || typeof contextUsage.percent === 'number') &&
      'contextWindow' in contextUsage &&
      typeof contextUsage.contextWindow === 'number');
  return (
    validContextUsage &&
    validDurableFlag(value) &&
    (!('team' in value) || value.team === undefined || (value.team === true && 'durable' in value && value.durable === true)) &&
    (!('backgroundCostUsd' in value) || value.backgroundCostUsd === undefined || typeof value.backgroundCostUsd === 'number') &&
    (value.gitBranch === null || typeof value.gitBranch === 'string') &&
    (!('gitScope' in value) ||
      value.gitScope === undefined ||
      value.gitScope === 'checkout' ||
      value.gitScope === 'detached' ||
      value.gitScope === 'hub' ||
      value.gitScope === 'none' ||
      value.gitScope === 'unavailable') &&
    (!('lifetimeCostUsd' in value) || value.lifetimeCostUsd === undefined || typeof value.lifetimeCostUsd === 'number') &&
    (!('usageBreakdown' in value) || value.usageBreakdown === undefined || isUsageBreakdown(value.usageBreakdown)) &&
    (!('tokenUsage' in value) || value.tokenUsage === undefined || isPimoteTokenTotals(value.tokenUsage)) &&
    (!('handedOffFrom' in value) || value.handedOffFrom === undefined || isHandoffOrigin(value.handedOffFrom))
  );
}

export function isCommandInfoArray(value: unknown): value is Array<CommandInfo> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isObject(item) &&
        'name' in item &&
        typeof item.name === 'string' &&
        'description' in item &&
        typeof item.description === 'string' &&
        'hasArgCompletions' in item &&
        typeof item.hasArgCompletions === 'boolean',
    )
  );
}
