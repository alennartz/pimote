export interface ParsedAssistantError {
  summary: string;
  detail?: string;
  requestId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseAssistantError(raw: string): ParsedAssistantError {
  const fallback = raw.trim() || 'Unknown provider error';

  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) {
      return { summary: fallback };
    }
    const parsed = value;
    const nested = isRecord(parsed.error) ? parsed.error : undefined;

    const message =
      typeof nested?.message === 'string' && nested.message.trim()
        ? nested.message.trim()
        : typeof parsed.message === 'string' && parsed.message.trim()
          ? parsed.message.trim()
          : fallback;
    const errorType =
      typeof nested?.type === 'string' && nested.type.trim() ? nested.type.trim() : typeof parsed.type === 'string' && parsed.type.trim() ? parsed.type.trim() : undefined;
    const requestId = typeof parsed.request_id === 'string' && parsed.request_id.trim() ? parsed.request_id.trim() : undefined;

    const result: ParsedAssistantError = {
      summary: errorType ? `${message} (${errorType})` : message,
      detail: fallback,
    };
    if (requestId) {
      result.requestId = requestId;
    }
    return result;
  } catch {
    return { summary: fallback };
  }
}
