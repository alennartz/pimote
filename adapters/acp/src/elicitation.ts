import type { CreateElicitationRequest, CreateElicitationResponse, ElicitationContentValue, ElicitationPropertySchema, ElicitationSchema } from '@agentclientprotocol/sdk/unstable';
import type { ExternalHarnessOpenOptions } from '@pimote/sdk/pimote';

type AskQuestion = NonNullable<ExternalHarnessOpenOptions['askQuestion']>;

interface Choice {
  label: string;
  value: string;
}

function parseOneOf(items: ReadonlyArray<unknown>): Array<Choice> | undefined {
  if (!items.length) {
    return undefined;
  }
  const choices: Array<Choice> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('const' in item) || !('title' in item)) {
      return undefined;
    }
    const value = item.const;
    const title = item.title;
    const description = 'description' in item ? item.description : undefined;
    if (typeof value !== 'string' || typeof title !== 'string') {
      return undefined;
    }
    choices.push({
      label: typeof description === 'string' && description ? `${title} — ${description}` : title,
      value,
    });
  }
  return choices;
}

function parseEnum(items: ReadonlyArray<unknown>): Array<Choice> | undefined {
  if (!items.length || !items.every((item): item is string => typeof item === 'string')) {
    return undefined;
  }
  return items.map((value) => ({ label: value, value }));
}

function enumChoices(prop: unknown): Array<Choice> | undefined {
  if (!prop || typeof prop !== 'object') {
    return undefined;
  }
  if ('oneOf' in prop && Array.isArray(prop.oneOf)) {
    return parseOneOf(prop.oneOf);
  }
  if ('enum' in prop && Array.isArray(prop.enum)) {
    return parseEnum(prop.enum);
  }
  return undefined;
}

function fieldTitle(requestMessage: string, key: string, prop: ElicitationPropertySchema, singleField: boolean): string {
  const title = typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim() : singleField && requestMessage.trim() ? requestMessage.trim() : key;
  const description = typeof prop.description === 'string' && prop.description.trim() ? prop.description.trim() : undefined;
  return description && description !== title ? `${title} — ${description}` : title;
}

function defaultLabel(prop: ElicitationPropertySchema): string {
  const fallback = 'default' in prop ? prop.default : undefined;
  if (typeof fallback === 'string' || typeof fallback === 'number') {
    const text = String(fallback).trim();
    if (text) {
      return text;
    }
  }
  return 'Type a custom answer';
}

async function askField(ask: AskQuestion, title: string, prop: ElicitationPropertySchema, signal: AbortSignal): Promise<{ answered: boolean; value?: ElicitationContentValue }> {
  if (prop.type === 'boolean') {
    const answer = await ask({ title, options: ['Yes', 'No'], allowCustomAnswer: false, signal });
    if (answer === undefined || signal.aborted) {
      return { answered: false };
    }
    return { answered: true, value: answer === 'Yes' };
  }

  if (prop.type === 'array') {
    const items = 'items' in prop ? prop.items : undefined;
    const choices = enumChoices(items);
    if (!choices?.length) {
      return { answered: false };
    }
    const remaining = new Map(choices.map((choice) => [choice.label, choice.value]));
    const done = 'Done choosing';
    const selected: Array<string> = [];
    while (remaining.size) {
      if (signal.aborted) {
        return { answered: false };
      }
      const offered = [...remaining.keys()];
      if (selected.length) {
        offered.push(done);
      }
      const answer = await ask({ title, options: offered, allowCustomAnswer: false, signal });
      if (!answer?.trim() || signal.aborted) {
        return { answered: false };
      }
      if (selected.length && answer === done) {
        break;
      }
      const mapped = remaining.get(answer);
      if (mapped === undefined) {
        return { answered: false };
      }
      selected.push(mapped);
      remaining.delete(answer);
    }
    return { answered: true, value: selected };
  }

  if (prop.type === 'string') {
    const choices = enumChoices(prop);
    if (choices?.length) {
      const byLabel = new Map(choices.map((choice) => [choice.label, choice.value]));
      const answer = await ask({ title, options: [...byLabel.keys()], allowCustomAnswer: false, signal });
      if (answer === undefined || signal.aborted) {
        return { answered: false };
      }
      const mapped = byLabel.get(answer);
      return mapped !== undefined ? { answered: true, value: mapped } : { answered: false };
    }
    const placeholder = defaultLabel(prop);
    const answer = await ask({ title, options: [placeholder], allowCustomAnswer: true, signal });
    if (answer === undefined || signal.aborted) {
      return { answered: false };
    }
    const defaultValue = 'default' in prop ? prop.default : undefined;
    if (answer === placeholder && !(typeof defaultValue === 'string' && defaultValue.trim() === placeholder)) {
      return { answered: false };
    }
    return { answered: true, value: answer };
  }

  if (prop.type === 'number' || prop.type === 'integer') {
    const placeholder = defaultLabel(prop);
    const answer = await ask({ title, options: [placeholder], allowCustomAnswer: true, signal });
    if (answer === undefined || signal.aborted) {
      return { answered: false };
    }
    const parsed = prop.type === 'integer' ? Number.parseInt(answer, 10) : Number(answer);
    if (!Number.isFinite(parsed) || (prop.type === 'integer' && !Number.isInteger(parsed))) {
      return { answered: false };
    }
    return { answered: true, value: parsed };
  }

  return { answered: false };
}

export async function handleFormElicitation(request: CreateElicitationRequest, ask: AskQuestion | undefined, signal: AbortSignal): Promise<CreateElicitationResponse> {
  if (!ask || request.mode !== 'form' || !('requestedSchema' in request) || !request.requestedSchema || typeof request.requestedSchema !== 'object') {
    return { action: 'decline' };
  }
  const schema = request.requestedSchema as ElicitationSchema;
  const properties = schema.properties ?? {};
  const entries = Object.entries(properties);
  if (!entries.length) {
    return { action: 'decline' };
  }
  const required = new Set(schema.required ?? []);
  const content: Record<string, ElicitationContentValue> = {};
  const singleField = entries.length === 1;
  for (const [key, prop] of entries) {
    if (signal.aborted) {
      return { action: 'cancel' };
    }
    const title = fieldTitle(request.message, key, prop, singleField);
    const result = await askField(ask, title, prop, signal);
    if (signal.aborted) {
      return { action: 'cancel' };
    }
    if (!result.answered || result.value === undefined) {
      if (required.has(key)) {
        return { action: 'cancel' };
      }
      continue;
    }
    content[key] = result.value;
  }
  return { action: 'accept', content };
}
