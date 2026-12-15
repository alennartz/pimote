import type { PimoteAgentMessage, PimoteSubagentPresentation } from '../../shared/dist/index.js';
import { readCodemodeCallSummaries } from '../../shared/dist/index.js';
import { describe, expect, it } from 'vitest';
import { lightMessage } from './transcript-light.js';

const heavy = 'a long hidden line\n'.repeat(10_000) + 'hidden tail';
const image = { url: '/i/abc', mimeType: 'image/png' };

function preview(message: PimoteAgentMessage) {
  const original = structuredClone(message);
  const light = lightMessage(message);
  expect(message).toEqual(original);
  expect(light.deferred).toBe(true);
  const wire = JSON.stringify(light);
  expect(wire).not.toContain('hidden tail');
  expect(wire.length).toBeLessThan(50_000);
  return light;
}

describe('lightMessage', () => {
  it.each(['assistant', 'user'])('keeps ordinary %s prose, inline backticks and image references in full', (role) => {
    const message: PimoteAgentMessage = {
      role,
      entryId: 'a',
      content: [
        { type: 'text', text: `Some \`\`\`inline\`\`\` text\n${heavy}` },
        { type: 'image', image },
      ],
    };
    expect(lightMessage(message)).toEqual(message);
  });

  it('keeps the user request after an expanded skill', () => {
    const light = preview({ role: 'user', content: [{ type: 'text', text: `<skill name="test">\n${heavy}\n</skill>\nMy request` }] });
    expect(light.content[0].text).toMatch(/^<skill name="test">\n.*<\/skill>\nMy request$/s);
  });

  it('previews reasoning and each large code fence without losing adjacent prose or small examples', () => {
    const light = preview({
      role: 'assistant',
      entryId: 'a',
      content: [
        { type: 'thinking', text: `one two three four five six seven eight ${heavy}` },
        { type: 'text', text: `Before\n\`\`\`ts\nconst a = 1;\n${heavy}\n\`\`\`\nBetween\n~~~js\nconst b = 2;\n${heavy}\n~~~\nAfter\n\`\`\`\nshort\n\`\`\`` },
      ],
    });
    expect(light.entryId).toBe('a');
    expect(light.content[0].text).toContain('one two three four five six seven eight');
    expect(light.content[1].text).toMatch(/^Before\n```ts\nconst a = 1;.*\n```\nBetween\n~~~js\nconst b = 2;.*\n~~~\nAfter\n```\nshort\n```$/s);
  });

  it('retains tool headers and useful input previews, including both sides of an edit', () => {
    const light = preview({
      role: 'assistant',
      content: [
        { type: 'tool_call', toolName: 'edit', toolCallId: 'e', args: { path: 'a.ts', edits: [{ oldText: `old ${heavy}`, newText: `new ${heavy}` }] } },
        { type: 'tool_call', toolName: 'write', args: { path: 'b.ts', content: `file ${heavy}` } },
        { type: 'tool_call', toolName: 'bash', args: { command: `echo ${heavy}` } },
        { type: 'tool_call', toolName: 'extension', args: { nested: [{ payload: heavy }] } },
      ],
    });
    expect(light.content).toMatchObject([
      { toolCallId: 'e', args: { path: 'a.ts', edits: [{ oldText: expect.stringMatching(/^old /), newText: expect.stringMatching(/^new /) }] } },
      { args: { path: 'b.ts', content: expect.stringMatching(/^file /) } },
      { args: { command: expect.stringMatching(/^echo /) } },
      { toolName: 'extension' },
    ]);
  });

  it('bounds extension arguments made up of many small fields', () => {
    const args = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`field${i}`, i]));
    preview({ role: 'assistant', content: [{ type: 'tool_call', toolName: 'extension', args }] });
  });

  it('bounds error and card metadata even if every individual field is short', () => {
    preview({ role: 'assistant', errorMessage: heavy, content: [] });
    preview({ role: 'toolResult', content: [{ type: 'tool_result', data: { question: 'Pick one', options: Array(10_000).fill('example') } }] });
  });

  it('preserves nested call previews when codemode details are deferred', () => {
    const calls = Array.from({ length: 20 }, (_, index) => ({
      id: String(index),
      name: 'read',
      status: 'ok',
      args: JSON.stringify({ path: `${index}.ts`, extra: 'x'.repeat(500) }),
    }));
    const message = preview({ role: 'toolResult', content: [{ type: 'tool_result', toolName: 'codemode', data: { calls, hidden: heavy } }] });
    const block = message.content[0];
    expect(block.type === 'tool_result' && readCodemodeCallSummaries(block.data)).toEqual(readCodemodeCallSummaries({ calls }));
  });

  it('bounds result text and structured data but preserves status, timing and images', () => {
    const light = preview({
      role: 'toolResult',
      content: [{ type: 'tool_result', toolCallId: 'e', result: `Error: ${heavy}`, data: { log: heavy }, isError: true, durationMs: 40, images: [image] }],
    });
    expect(light.content[0]).toMatchObject({ toolCallId: 'e', result: expect.stringMatching(/^Error: /), isError: true, durationMs: 40, images: [image] });
  });

  it('keeps card identity and outcome without duplicating subagent output in custom bodies, details and presentations', () => {
    const card: PimoteSubagentPresentation = {
      kind: 'completion',
      state: 'complete',
      path: [],
      data: { operation: 'completion', parameters: {}, result: { path: ['child'], state: 'idle', output: heavy } },
    };
    const custom = preview({ role: 'custom', customType: 'subagents', content: [{ type: 'text', text: `Report: ${heavy}` }], details: { nested: heavy }, presentations: [card] });
    expect(custom.presentations?.[0]).toMatchObject({ kind: 'completion', data: { result: { path: ['child'], state: 'idle' } } });
    const call = preview({ role: 'assistant', content: [{ type: 'tool_call', toolName: 'wait', presentation: card }] });
    expect(call.content[0]).toMatchObject({ presentation: custom.presentations?.[0] });
  });

  it('previews native bash output including its fallback text without losing exit status', () => {
    const light = preview({ role: 'bashExecution', command: 'build', output: `starting ${heavy}`, exitCode: 2, content: [{ type: 'text', text: `$ build\nstarting ${heavy}` }] });
    expect(light).toMatchObject({ command: 'build', output: expect.stringMatching(/^starting /), exitCode: 2 });
  });

  it('keeps the names and removal state of collapsed system sections', () => {
    const light = preview({ role: 'system', sections: { prompt: heavy, previous: null }, content: [] });
    expect(light.sections).toEqual({ prompt: expect.any(String), previous: null });
  });
});
