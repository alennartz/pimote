export function shortConversationId(conversationId: string): string {
  const start = conversationId.indexOf('~') + 1;
  return conversationId.slice(start, start + 8);
}

export interface ConversationSummarySource {
  durable?: true;
  workspace?: { agent?: { name?: string } } | null;
  extensionTitle?: string | null;
  conversationName?: string | null;
  firstMessage?: string | undefined;
  contextUsage?: {
    percent: number | null;
    contextWindow: number;
  } | null;
}

export function getWorkingDirectoryName(cwd: string | null | undefined, workspace?: { path: string; name: string } | null): string | null {
  if (!cwd) {
    return null;
  }
  if (workspace?.path === cwd && workspace.name) {
    return workspace.name;
  }
  const windowsPath = /^[a-zA-Z]:[\\/]/.test(cwd) || cwd.startsWith(String.raw`\\`);
  const segments = cwd.split(windowsPath ? /[\\/]+/ : /\/+/).filter(Boolean);
  if (segments.length === 0) {
    return '/';
  }
  if (windowsPath && segments.length === 1 && /^[a-zA-Z]:$/.test(segments[0])) {
    return cwd.slice(0, 3);
  }
  return segments.at(-1) ?? null;
}

export function getConversationDisplayName(conversation: ConversationSummarySource | null | undefined): string | null {
  if (!conversation) {
    return null;
  }
  if (conversation.durable && conversation.workspace?.agent?.name) {
    return conversation.workspace.agent.name;
  }
  if (conversation.extensionTitle) {
    return conversation.extensionTitle;
  }
  if (conversation.conversationName) {
    return conversation.conversationName;
  }
  if (conversation.firstMessage) {
    return conversation.firstMessage.length > 60 ? conversation.firstMessage.slice(0, 60) + '…' : conversation.firstMessage;
  }
  return null;
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(0)}M`;
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(0)}k`;
  }
  return `${n}`;
}

export function getContextDisplay(conversation: ConversationSummarySource | null | undefined, opts: { compact?: boolean } = {}): string | null {
  const percent = conversation?.contextUsage?.percent;
  const contextWindow = conversation?.contextUsage?.contextWindow ?? 0;

  if (opts.compact) {
    if (percent !== null && percent !== undefined) {
      return `${Math.round(percent)}%`;
    }
    if (contextWindow > 0) {
      return formatTokenCount(contextWindow);
    }
    return null;
  }

  if (percent !== null && percent !== undefined) {
    return `${percent.toFixed(1)}%/${formatTokenCount(contextWindow)}`;
  }
  if (contextWindow > 0) {
    return `?/${formatTokenCount(contextWindow)}`;
  }
  return null;
}

export function getContextTone(percent: number | null | undefined): 'normal' | 'warning' | 'critical' {
  if (percent !== null && percent !== undefined && percent > 90) {
    return 'critical';
  }
  if (percent !== null && percent !== undefined && percent > 70) {
    return 'warning';
  }
  return 'normal';
}
