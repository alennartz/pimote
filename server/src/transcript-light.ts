import { readCodemodeCallSummaries } from '../../shared/dist/index.js';
import type { PimoteAgentMessage, PimoteMessageContent } from '../../shared/dist/index.js';

const PREVIEW = 2048;
const boundedTextRoles = new Set(['custom', 'bashExecution', 'branchSummary', 'compactionSummary', 'system']);
const nativeInputs = new Set(['read', 'write', 'edit', 'bash', 'codemode', 'ask_user']);

function hasFields(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

/** Only shorten closed fences; an unmatched marker must not swallow subsequent prose. */
function previewMarkdown(text: string, clip: (body: string) => string): string {
  if (text.length <= PREVIEW) {
    return text;
  }
  let open: { marker: string; start: number } | undefined;
  let result = '';
  let copied = 0;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const [, marker, info] = match;
    if (!open) {
      if (marker.startsWith('`') && info.includes('`')) {
        continue;
      }
      open = { marker, start: match.index + match[0].length };
    } else if (marker.startsWith(open.marker) && !info.trim()) {
      if (match.index - open.start > PREVIEW) {
        result += text.slice(copied, open.start) + clip(text.slice(open.start, match.index)) + '\n';
        copied = match.index;
      }
      open = undefined;
    }
  }
  return copied ? result + text.slice(copied) : text;
}

/** Settled transcript rows retain their renderable shape until the complete entry is requested. */
export function lightMessage(message: PimoteAgentMessage): PimoteAgentMessage {
  let deferred = false;

  function clip(text: string, limit = PREVIEW): string {
    if (text.length <= limit) {
      return text;
    }
    deferred = true;
    return text.slice(0, limit) + '…';
  }

  // Keep structured inputs (including edit pairs) and card metadata usable by the native renderers.
  function bounded<T>(value: T): T | undefined {
    if (JSON.stringify(value).length <= 32 * 1024) {
      return value;
    }
    deferred = true;
    return undefined;
  }

  function structured<T>(value: T): T | undefined {
    const copy = structuredClone(value);
    trimFields(copy);
    return bounded(copy);
  }

  function trimFields(value: unknown): void {
    if (!hasFields(value)) {
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string') {
        if (item.length > PREVIEW) {
          Object.assign(value, { [key]: clip(item) });
        }
      } else {
        if ((key === 'edits' || key === 'posts') && Array.isArray(item) && item.length > 4) {
          item.length = 4;
          deferred = true;
        }
        trimFields(item);
      }
    }
  }

  function payload<T>(value: T): T | string {
    if (typeof value === 'string') {
      return clip(value);
    }
    if (!value || typeof value !== 'object') {
      return value;
    }
    const json = JSON.stringify(value);
    return json.length > PREVIEW * 2 ? clip(json) : value;
  }

  function block(item: PimoteMessageContent): PimoteMessageContent {
    if (item.type === 'image') {
      return item;
    }
    const light = { ...item };
    if (light.text) {
      if (light.type === 'thinking') {
        light.text = clip(light.text, 256);
      } else if (light.type !== 'text' || boundedTextRoles.has(message.role)) {
        light.text = clip(light.text);
      } else if (message.role === 'assistant') {
        light.text = previewMarkdown(light.text, clip);
      } else if (message.role === 'user') {
        light.text = light.text.replace(/^(<skill\s+name="[^"]+"[^>]*>)([\s\S]*?)<\/skill>/, (_, tag: string, body: string) => `${tag}${clip(body)}</skill>`);
      }
    }
    if (light.type === 'tool_call') {
      light.args = nativeInputs.has(light.toolName ?? '') && hasFields(light.args) ? structured(light.args) : payload(light.args);
      if (light.presentation) {
        light.presentation = structured(light.presentation);
      }
    }
    if (light.type === 'tool_result') {
      light.result = payload(light.result);
    }
    if (light.data !== undefined) {
      const data = light.data;
      if (light.toolName === 'codemode' && hasFields(data) && 'calls' in data && Array.isArray(data.calls) && JSON.stringify(data).length > PREVIEW * 2) {
        const summaries = readCodemodeCallSummaries({ calls: data.calls.slice(0, 32) });
        light.data = bounded({ calls: summaries.map(({ argsPreview, ...call }) => ({ ...call, args: argsPreview })) });
        deferred = true;
      } else if (light.toolName === 'pimote_render') {
        light.data = bounded(data);
      } else if (hasFields(data) && ('question' in data || (light.toolName === 'pimote_ask_manager' && 'sessionId' in data))) {
        light.data = structured(data);
      } else {
        light.data = payload(data);
      }
    }
    return light;
  }

  const light = { ...message, content: message.content.map(block) };
  if (message.details !== undefined) {
    const details = message.details;
    light.details = message.customType === 'subagents' && hasFields(details) && 'boardPosts' in details ? structured(details) : payload(details);
  }
  if (message.presentations) {
    light.presentations = structured(message.presentations);
  }
  if (message.sections) {
    light.sections = structured(message.sections);
  }
  if (message.errorMessage) {
    light.errorMessage = clip(message.errorMessage);
  }
  if (message.command) {
    light.command = clip(message.command);
  }
  if (message.output) {
    light.output = clip(message.output);
  }
  return deferred ? { ...light, deferred } : message;
}
