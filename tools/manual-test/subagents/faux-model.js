// Scripted model for the subagents smoke.
//
// Pi loads this file as an extension in every session: the root sessions that
// Pimote opens and the child sessions that my-pi creates. It registers the
// provider `smoke-faux` with the model `scripted`. Each model request posts
// the request context to the control server of run.mjs and streams the reply
// that the control server returns.
//
// SUBAGENT_SMOKE_CONTROL_URL names the control endpoint.

import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';

const CONTROL_URL = process.env.SUBAGENT_SMOKE_CONTROL_URL;
const REQUEST_SLOTS = 100_000;

let nextCallId = 0;

/** Text of one transcript content value, without images. */
function plainContent(content) {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content.flatMap((block) => {
    if (block.type === 'text') {
      return [{ type: 'text', text: block.text }];
    }
    if (block.type === 'toolCall') {
      return [{ type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments }];
    }
    return [];
  });
}

/** One transcript message as the control server reads it. System sections become text. */
function plainMessage(message) {
  const content = plainContent(message.content);
  if (message.role === 'system') {
    for (const section of Object.values(message.sections ?? {})) {
      if (typeof section === 'string') {
        content.push({ type: 'text', text: section });
      }
    }
  }
  const plain = { role: message.role, content };
  if (message.toolCallId) {
    plain.toolCallId = message.toolCallId;
  }
  if (message.toolName) {
    plain.toolName = message.toolName;
  }
  if (message.isError) {
    plain.isError = true;
  }
  return plain;
}

function requestBody(context) {
  return {
    systemPrompt: typeof context.systemPrompt === 'string' ? context.systemPrompt : '',
    messages: (context.messages ?? []).map(plainMessage),
  };
}

function replyMessage(reply) {
  const blocks = (reply.blocks ?? []).map((block) =>
    block.type === 'toolCall' ? fauxToolCall(block.name, block.arguments ?? {}, { id: `smoke_call_${process.pid}_${++nextCallId}` }) : fauxText(block.text ?? ''),
  );
  const hasToolCall = blocks.some((block) => block.type === 'toolCall');
  return fauxAssistantMessage(blocks, { stopReason: hasToolCall ? 'toolUse' : 'stop' });
}

async function scriptedStep(context, options) {
  if (!CONTROL_URL) {
    return fauxAssistantMessage('SUBAGENT_SMOKE_CONTROL_URL is not set.');
  }
  const response = await fetch(CONTROL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody(context)),
    signal: options?.signal,
  });
  if (!response.ok) {
    throw new Error(`smoke control server answered ${response.status}: ${await response.text()}`);
  }
  return replyMessage(await response.json());
}

export default function smokeFauxModel(pi) {
  const faux = fauxProvider({
    provider: 'smoke-faux',
    models: [{ id: 'scripted', name: 'Scripted smoke model', reasoning: false, input: ['text'], contextWindow: 200_000, maxTokens: 16_384 }],
    tokensPerSecond: 400,
  });
  faux.setResponses(Array.from({ length: REQUEST_SLOTS }, () => scriptedStep));
  pi.registerProvider(faux.provider);
}
