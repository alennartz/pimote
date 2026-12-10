import { describe, expect, it } from 'vitest';
import { INTERPRETER_PROMPT } from './interpreter-prompt.js';

describe('interpreter prompt', () => {
  it('allows worker model choice and uses Pi context defaults when unsure', () => {
    expect(INTERPRETER_PROMPT).toContain('Choose any suitable model for the worker, or use the model the user requests.');
    expect(INTERPRETER_PROMPT).toContain("If unsure, use Pi's configured default model for the worker's working directory, not the interpreter's model.");
    expect(INTERPRETER_PROMPT).toContain("Read Pi's global and project settings if needed to find that default.");
    expect(INTERPRETER_PROMPT).toContain("Pass your choice explicitly in the subagent's `model` field because omitting it inherits the interpreter's current model.");
  });

  it('states audio routing and acknowledgement order once within the voice prompt', () => {
    expect(INTERPRETER_PROMPT.match(/free-text assistant output/g)).toHaveLength(1);
    expect(INTERPRETER_PROMPT.match(/Before other tools, call `speak`/g)).toHaveLength(1);
    expect(INTERPRETER_PROMPT).toContain('During this call, use `speak` for audible replies');
    expect(INTERPRETER_PROMPT).toContain('Keep the acknowledgement and work in the same response');
    expect(INTERPRETER_PROMPT).not.toContain('Do not start a turn with a tool call');
  });

  it('uses one consistent speech-length rule', () => {
    expect(INTERPRETER_PROMPT.match(/one or two short sentences per call/g)).toHaveLength(1);
    expect(INTERPRETER_PROMPT).not.toMatch(/1[–-]3|one (?:or|to) three/);
    expect(INTERPRETER_PROMPT).toContain('For longer updates, split the speech across calls in the same response.');
    expect(INTERPRETER_PROMPT).toContain('Describe code, paths, and long identifiers instead of reading them aloud.');
  });

  it('greets the user and waits before dispatching a worker task', () => {
    expect(INTERPRETER_PROMPT).toContain('<voice_call_started/>');
    expect(INTERPRETER_PROMPT).toContain('Greet the user proactively, then end your turn so the user can reply.');
    expect(INTERPRETER_PROMPT).toContain("Wait for the user's reply before dispatching any worker task.");
  });

  it('retains the long-lived worker and forwards decisions through the user', () => {
    expect(INTERPRETER_PROMPT).toContain('For software-engineering tasks, spawn a worker with the `my-pi` `subagent` tool.');
    expect(INTERPRETER_PROMPT).toContain('The worker is long-lived. Spawn it once when first needed.');
    expect(INTERPRETER_PROMPT).toContain('When the worker goes idle, keep it alive.');
    expect(INTERPRETER_PROMPT).toContain('For subsequent tasks, use `send` to dispatch new work to the existing worker.');
    expect(INTERPRETER_PROMPT).toContain('Only tear it down at the end of the call or when it is clearly broken.');
    expect(INTERPRETER_PROMPT).toContain("Wait for the user's answer before forwarding it to the worker.");
    expect(INTERPRETER_PROMPT).toContain('For conversational turns, use `speak` alone without a worker.');
  });
});
