import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { sessionEntryToContextMessages } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { IMAGE_TOO_LARGE_PLACEHOLDER, MAX_IMAGE_BASE64_LENGTH } from '../../shared/dist/index.js';
import type { HandoffOrigin, HarnessSwitchDetails, PimoteAgentMessage, PimoteImageContent, PimoteMessageContent, PimoteUsage } from '../../shared/dist/index.js';
import { registerImage } from './image-registry.js';

export const HANDED_OFF_FROM_CUSTOM_TYPE = 'pimote:handed-off-from';

export function extractHarnessSwitchDetails(details: unknown): HarnessSwitchDetails | undefined {
  if (!isRecord(details)) {
    return undefined;
  }
  const candidate = 'harnessSwitch' in details ? details.harnessSwitch : undefined;
  if (!isRecord(candidate) || typeof candidate.fromHarnessId !== 'string' || typeof candidate.toHarnessId !== 'string' || typeof candidate.toHarnessLabel !== 'string') {
    return undefined;
  }
  const parsed: HarnessSwitchDetails = {
    fromHarnessId: candidate.fromHarnessId,
    toHarnessId: candidate.toHarnessId,
    toHarnessLabel: candidate.toHarnessLabel,
  };
  if (typeof candidate.toModel === 'string' && candidate.toModel) {
    parsed.toModel = candidate.toModel;
  }
  if (typeof candidate.freshSessionOnly === 'boolean') {
    parsed.freshSessionOnly = candidate.freshSessionOnly;
  }
  return parsed;
}

export function extractHandoffOriginFromEntries(entries: ReadonlyArray<SessionEntry>): HandoffOrigin | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === 'custom' && entry.customType === HANDED_OFF_FROM_CUSTOM_TYPE && isRecord(entry.data) && typeof entry.data.sessionId === 'string' && entry.data.sessionId) {
      const origin: HandoffOrigin = { sessionId: entry.data.sessionId };
      if (typeof entry.data.entryId === 'string' && entry.data.entryId) {
        origin.entryId = entry.data.entryId;
      }
      if (typeof entry.data.title === 'string' && entry.data.title) {
        origin.title = entry.data.title;
      }
      return origin;
    }
  }
  return undefined;
}

/** The SDK usage carried by assistant and tool-result messages. */
type SdkUsage = NonNullable<Extract<AgentMessage, { role: 'assistant' | 'toolResult' }>['usage']>;

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Adapt one SDK usage snapshot to the self-contained Pimote wire shape.
 * Invalid required fields are rejected at this SDK boundary. Optional subset
 * fields are included only when they are valid numbers.
 */
function mapUsage(usage: SdkUsage | undefined): PimoteUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const cost = usage.cost;
  if (
    !isFiniteNonNegative(usage.input) ||
    !isFiniteNonNegative(usage.output) ||
    !isFiniteNonNegative(usage.cacheRead) ||
    !isFiniteNonNegative(usage.cacheWrite) ||
    !isFiniteNonNegative(usage.totalTokens) ||
    !cost ||
    !isFiniteNonNegative(cost.input) ||
    !isFiniteNonNegative(cost.output) ||
    !isFiniteNonNegative(cost.cacheRead) ||
    !isFiniteNonNegative(cost.cacheWrite) ||
    !isFiniteNonNegative(cost.total)
  ) {
    return undefined;
  }

  const mapped: PimoteUsage = {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost: {
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      total: cost.total,
    },
  };
  if (isFiniteNonNegative(usage.cacheWrite1h)) {
    mapped.cacheWrite1h = usage.cacheWrite1h;
  }
  if (isFiniteNonNegative(usage.reasoning)) {
    mapped.reasoning = usage.reasoning;
  }
  return mapped;
}

/** Map usage from an SDK assistant or tool-result message. */
export function mapAgentMessageUsage(message: AgentMessage | undefined): PimoteUsage | undefined {
  return message && (message.role === 'assistant' || message.role === 'toolResult') ? mapUsage(message.usage) : undefined;
}

/**
 * The element type of any array-shaped AgentMessage content, derived from the
 * real union rather than hand-mirrored. Resolves to the pi-ai
 * TextContent | ThinkingContent | ToolCall | ImageContent union.
 */
type AgentContentItem = Extract<Extract<AgentMessage, { role: 'assistant' | 'user' | 'toolResult' | 'custom' }>['content'], ReadonlyArray<unknown>>[number];

type AgentImageContent = Extract<AgentContentItem, { type: 'image' }>;

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Pi tool results and persisted custom-entry data have extension-defined keys; consumers validate fields before use.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const mappedImageCache = new WeakMap<AgentImageContent, PimoteImageContent | null>();

function mapImageContent(item: AgentImageContent): PimoteImageContent | undefined {
  const cached = mappedImageCache.get(item);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  if (item.data.length > MAX_IMAGE_BASE64_LENGTH) {
    mappedImageCache.set(item, null);
    return undefined;
  }
  const url = registerImage(item.mimeType, Buffer.from(item.data, 'base64'));
  const mapped = url ? { url, mimeType: item.mimeType } : null;
  mappedImageCache.set(item, mapped);
  return mapped ?? undefined;
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

export function limitToolExecutionResultImages(result: unknown) {
  if (!isRecord(result)) {
    return result;
  }
  const wrapper = result;
  const rawContent = wrapper.content;
  const hasContent = isUnknownArray(rawContent);
  const content = isUnknownArray(rawContent) ? [...rawContent] : [];
  let changed = false;
  const boundedContent = content.map((block) => {
    if (!isRecord(block)) {
      return block;
    }
    const image = block;
    if (image.type !== 'image' || typeof image.data !== 'string') {
      return block;
    }
    changed = true;
    if (image.data.length > MAX_IMAGE_BASE64_LENGTH || typeof image.mimeType !== 'string' || !image.mimeType.startsWith('image/')) {
      return { type: 'text', text: IMAGE_TOO_LARGE_PLACEHOLDER };
    }
    const url = registerImage(image.mimeType, Buffer.from(image.data, 'base64'));
    return url ? { type: 'image', url, mimeType: image.mimeType } : { type: 'text', text: IMAGE_TOO_LARGE_PLACEHOLDER };
  });
  const structured = wrapper.structuredContent;
  const structuredImage = isRecord(structured) ? structured : undefined;
  let structuredContent = structured;
  let oversizedStructuredImage = false;
  if (structuredImage?.type === 'image' && typeof structuredImage.data === 'string') {
    changed = true;
    if (structuredImage.data.length > MAX_IMAGE_BASE64_LENGTH || typeof structuredImage.mimeType !== 'string' || !structuredImage.mimeType.startsWith('image/')) {
      oversizedStructuredImage = true;
      structuredContent = undefined;
    } else {
      const url = registerImage(structuredImage.mimeType, Buffer.from(structuredImage.data, 'base64'));
      if (url) {
        structuredContent = { type: 'image', url, mimeType: structuredImage.mimeType };
      } else {
        oversizedStructuredImage = true;
        structuredContent = undefined;
      }
    }
  }
  if (!changed) {
    return result;
  }
  if (oversizedStructuredImage && !boundedContent.some((block) => isRecord(block) && block.type === 'text')) {
    boundedContent.push({ type: 'text', text: IMAGE_TOO_LARGE_PLACEHOLDER });
  }
  const boundedResult = { ...result };
  if (hasContent || oversizedStructuredImage) {
    boundedResult.content = boundedContent;
  }
  if (structuredContent !== structured || oversizedStructuredImage) {
    boundedResult.structuredContent = structuredContent;
  }
  return boundedResult;
}

/** Session entries whose relative order must match buildSessionContext's message list. */
export type SdkSessionEntry = SessionEntry;

/**
 * Decides whether a persisted custom entry (pi.appendEntry) is surfaced to
 * clients. Pimote mirrors the TUI's visibility rule: an entry renders only
 * when its extension registered an entry renderer for its customType —
 * entries without one (e.g. session-resume's idle markers) are state, not
 * transcript content, and stay invisible in both UIs.
 */
export type CustomEntryVisibility = (customType: string) => boolean;

/**
 * Build the TUI-parity visibility predicate for a session. Reads
 * `session.extensionRunner` at call time so extension reloads (which swap the
 * runner) are picked up without rebuilding the predicate.
 */
export function rendererRegisteredVisibility(session: Pick<AgentSession, 'extensionRunner'>): CustomEntryVisibility {
  return (customType) => !!session.extensionRunner?.getEntryRenderer?.(customType);
}

/**
 * Derive display text for a custom entry's data payload. Extensions appendEntry()
 * arbitrary JSON; pimote has no web renderer for it, so render generically:
 * a string payload or a string text/markdown/content field becomes the body,
 * anything else falls back to pretty-printed JSON.
 */
export function customEntryDisplayText(data: unknown): string | undefined {
  if (typeof data === 'string') {
    return data || undefined;
  }
  if (isRecord(data)) {
    for (const key of ['text', 'markdown', 'content'] as const) {
      const value = data[key];
      if (typeof value === 'string' && value) {
        return value;
      }
    }
    const json = JSON.stringify(data, null, 2);
    // An empty object has nothing to show — render a label-only card.
    return json === '{}' ? undefined : json;
  }
  return undefined;
}

/** Map a persisted custom entry to a display-only wire message. */
export function mapCustomEntry(entry: Extract<SessionEntry, { type: 'custom' }>): PimoteAgentMessage {
  const text = customEntryDisplayText(entry.data);
  const mapped: PimoteAgentMessage = {
    role: 'custom',
    content: text ? [{ type: 'text', text }] : [],
    customType: entry.customType,
    display: true,
    fromEntry: true,
    entryId: entry.id,
  };
  if ('details' in entry && entry.details !== undefined) {
    mapped.details = entry.details;
  }
  return mapped;
}

/**
 * Map a message array, omitting the session's leading system message (the full
 * base prompt — pure noise in a chat UI). Later system messages are pi 0.87+
 * prompt-section deltas and map to compact wire entries.
 */
export function mapAgentMessages(messages: Array<AgentMessage>): Array<PimoteAgentMessage> {
  let seenSystem = false;
  return messages.flatMap((message) => {
    if (message.role === 'system' && !seenSystem) {
      seenSystem = true;
      return [];
    }
    return [mapAgentMessage(message)];
  });
}

/**
 * Map the SDK's compaction-aware context entries to durable wire messages.
 *
 * `sessionEntryToContextMessages` owns entry-to-message semantics; this
 * mapper only adapts its output and keeps each message paired with its source
 * entry ID. Entries that produce no context message are omitted — except
 * custom entries passing `customEntryVisible`, which are surfaced as
 * display-only messages (never sent to the LLM; see mapCustomEntry).
 */
export function mapContextEntries(entries: ReadonlyArray<SessionEntry>, customEntryVisible?: CustomEntryVisibility): Array<PimoteAgentMessage> {
  let seenSystem = false;
  return entries.flatMap((entry) => {
    if (entry.type === 'custom' && customEntryVisible?.(entry.customType)) {
      return [mapCustomEntry(entry)];
    }
    // Skip the leading system message (the base prompt) — same rule as
    // mapAgentMessages; extractMessageEntryIds mirrors it to keep the ID zip aligned.
    const messages = sessionEntryToContextMessages(entry).filter((message) => {
      if (message.role !== 'system' || seenSystem) {
        return true;
      }
      seenSystem = true;
      return false;
    });
    return messages.map((message) => {
      const mapped = { ...mapAgentMessage(message), entryId: entry.id };
      if (entry.type === 'message' && message.role === 'user' && entry.submission) {
        mapped.submissionId = entry.submission.id;
        mapped.username = entry.submission.username;
      }
      if (entry.type === 'compaction' && message.role === 'compactionSummary') {
        const harnessSwitch = extractHarnessSwitchDetails(entry.details);
        if (harnessSwitch) {
          mapped.harnessSwitch = harnessSwitch;
        }
      }
      return mapped;
    });
  });
}

/**
 * Extract entry IDs from branch entries in the same order that
 * buildSessionContext produces messages. This mirrors the SDK's
 * compaction/branch-summary ordering so IDs can be zipped 1:1 with
 * the mapped PimoteAgentMessage array.
 *
 * (buildSessionContext() itself returns only messages, not their entry IDs,
 * so this ordering must be reproduced here — see the SDK's session-manager.)
 */
export function extractMessageEntryIds(branch: ReadonlyArray<SessionEntry>, customEntryVisible?: CustomEntryVisibility): Array<string> {
  // Find the last compaction entry on the path
  let compaction: Extract<SessionEntry, { type: 'compaction' }> | null = null;
  for (const entry of branch) {
    if (entry.type === 'compaction') {
      compaction = entry;
    }
  }

  const ids: Array<string> = [];
  // Mirrors mapContextEntries: the leading system message entry contributes no message.
  let seenSystemEntry = false;

  const appendId = (entry: SessionEntry) => {
    if (entry.type === 'message') {
      if (entry.message?.role === 'system' && !seenSystemEntry) {
        seenSystemEntry = true;
        return;
      }
      ids.push(entry.id);
    } else if (entry.type === 'custom_message') {
      ids.push(entry.id);
    } else if (entry.type === 'branch_summary' && entry.summary) {
      ids.push(entry.id);
    }
    // Custom entries contribute an id ONLY when mapContextEntries surfaces
    // them — pass the same predicate to both or the id/message zip desyncs.
    else if (entry.type === 'custom' && customEntryVisible?.(entry.customType)) {
      ids.push(entry.id);
    }
  };

  if (compaction) {
    // Compaction summary message maps to the compaction entry
    ids.push(compaction.id);

    const compactionIdx = branch.findIndex((e) => e.type === 'compaction' && e.id === compaction.id);

    // Kept messages before the compaction entry
    let foundFirstKept = false;
    for (let i = 0; i < compactionIdx; i++) {
      if (branch[i].id === compaction.firstKeptEntryId) {
        foundFirstKept = true;
      }
      if (foundFirstKept) {
        appendId(branch[i]);
      }
    }

    // Messages after the compaction entry
    for (let i = compactionIdx + 1; i < branch.length; i++) {
      appendId(branch[i]);
    }
  } else {
    for (const entry of branch) {
      appendId(entry);
    }
  }

  return ids;
}

/** Map an AgentMessage content array (or bare string) to wire content blocks. */
function mapContentBlocks(content: string | ReadonlyArray<AgentContentItem>): Array<PimoteMessageContent> {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  const out: Array<PimoteMessageContent> = [];
  for (const item of content) {
    switch (item.type) {
      case 'text':
        out.push({ type: 'text', text: item.text });
        break;
      case 'thinking':
        out.push({ type: 'thinking', text: item.thinking });
        break;
      case 'toolCall':
        out.push({ type: 'tool_call', toolCallId: item.id, toolName: item.name, args: item.arguments });
        break;
      case 'image': {
        const image = mapImageContent(item);
        if (image) {
          out.push({ type: 'image', image });
        } else {
          out.push({ type: 'text', text: IMAGE_TOO_LARGE_PLACEHOLDER });
        }
        break;
      }
    }
  }
  return out;
}

export function toolOutputText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (!isRecord(value) || !isUnknownArray(value.content)) {
    return '';
  }
  const parts: Array<string> = [];
  for (const item of value.content) {
    if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

export function mapAgentMessage(msg: AgentMessage & Pick<PimoteAgentMessage, 'author'>): PimoteAgentMessage {
  switch (msg.role) {
    case 'toolResult': {
      // Join every text block. Tools may split one result across blocks
      // (codemode emits a status header block plus one block per script
      // output item); taking only the first drops the payload.
      const texts: Array<string> = [];
      const images: Array<PimoteImageContent> = [];
      for (const item of msg.content) {
        if (item.type === 'text') {
          texts.push(item.text);
        } else if (item.type === 'image') {
          const image = mapImageContent(item);
          if (image) {
            images.push(image);
          } else {
            texts.push(IMAGE_TOO_LARGE_PLACEHOLDER);
          }
        }
      }
      const text = texts.length > 0 ? texts.join('\n') : undefined;
      const usage = mapAgentMessageUsage(msg);
      const toolResult = {
        type: 'tool_result',
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        result: text,
      } as Extract<PimoteMessageContent, { type: 'tool_result' }>;
      if (images.length > 0) {
        toolResult.images = images;
      }
      if (msg.details !== undefined && msg.details !== null) {
        toolResult.data = msg.details;
      }
      toolResult.isError = msg.isError || undefined;
      if (msg.durationMs !== undefined) {
        toolResult.durationMs = msg.durationMs;
      }
      const mapped = {
        role: 'toolResult',
        content: [toolResult],
        createdAtMs: msg.timestamp,
      } as PimoteAgentMessage;
      if (usage) {
        mapped.usage = usage;
      }
      return mapped;
    }

    case 'custom': {
      const mapped = {
        role: 'custom',
        content: mapContentBlocks(msg.content),
        customType: msg.customType,
        display: msg.display,
      } as PimoteAgentMessage;
      if (msg.details !== undefined) {
        mapped.details = msg.details;
      }
      return mapped;
    }

    case 'assistant': {
      const content = mapContentBlocks(msg.content);
      const usage = mapAgentMessageUsage(msg);
      // An explicit abort can legitimately leave an empty assistant message.
      const aborted = msg.stopReason === 'aborted';
      if (content.length === 0 && !aborted) {
        console.warn('[message-mapper] Empty content array for assistant message');
      }
      const mapped = { role: 'assistant', content } as PimoteAgentMessage;
      if (aborted) {
        mapped.aborted = true;
      }
      if (typeof msg.errorMessage === 'string') {
        mapped.errorMessage = msg.errorMessage;
      }
      if (usage) {
        mapped.usage = usage;
      }
      return mapped;
    }

    case 'user': {
      const mapped: PimoteAgentMessage = { role: 'user', content: mapContentBlocks(msg.content), createdAtMs: msg.timestamp };
      if (msg.author) {
        mapped.author = msg.author;
        if (msg.author.kind === 'human') {
          mapped.username = msg.author.id;
        }
      }
      return mapped;
    }

    case 'bashExecution': {
      // Keep the display text for clients that only know the generic message
      // shape, while carrying Pi's native result metadata for status-aware
      // rendering after a context resync.
      const mapped = {
        role: 'bashExecution',
        content: [{ type: 'text', text: `$ ${msg.command}\n${msg.output}` }],
        command: msg.command,
        output: msg.output,
        cancelled: msg.cancelled,
        truncated: msg.truncated,
      } as PimoteAgentMessage;
      if (msg.exitCode !== undefined) {
        mapped.exitCode = msg.exitCode;
      }
      if (msg.fullOutputPath !== undefined) {
        mapped.fullOutputPath = msg.fullOutputPath;
      }
      if (msg.excludeFromContext !== undefined) {
        mapped.excludeFromContext = msg.excludeFromContext;
      }
      return mapped;
    }

    case 'branchSummary':
    case 'compactionSummary':
      return { role: msg.role, content: msg.summary ? [{ type: 'text', text: msg.summary }] : [] };

    case 'system': {
      // Harness→model prompt bookkeeping (pi 0.87+): named prompt-section deltas.
      // The leading base-prompt message is omitted by the list mappers above; live
      // single-message paths (event buffer) surface later deltas as compact entries.
      const mapped = { role: 'system', content: mapContentBlocks(msg.content) } as PimoteAgentMessage;
      if (msg.sections && Object.keys(msg.sections).length > 0) {
        mapped.sections = msg.sections;
      }
      return mapped;
    }

    default: {
      // Exhaustiveness guard: a new AgentMessage role fails to compile here.
      const _exhaustive: never = msg;
      void _exhaustive;
      return { role: 'unknown', content: [] };
    }
  }
}
