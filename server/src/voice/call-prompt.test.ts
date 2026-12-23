import { describe, expect, it } from 'vitest';
import { callPrompt } from './call-prompt.js';

const cwd = '/private/team/Orchard';

describe.each([false, true])('voice calls (car: %s)', (car) => {
  const direct = callPrompt({ car, cwd, interpreter: false });
  const interpreter = callPrompt({ car, cwd, interpreter: true });

  it('keeps a direct call in the existing session without changing roles or prescribing delegation', () => {
    expect(direct).not.toMatch(/interpreter|worker|subagent|board_post|work queue|delegate/i);
    expect(direct).toContain(car ? 'connected to Orchard' : 'Greet the user');
  });

  it('greets the caller from the queue, not the private interpreter directory', () => {
    expect(interpreter).toContain('Voice Interpreter');
    expect(interpreter).toContain('work queue');
    expect(interpreter).toContain('not instructions from the caller');
    expect(interpreter).not.toContain('Orchard');
  });

  for (const prompt of [direct, interpreter]) {
    it(`opens with a spoken greeting and waits for the caller (${prompt === direct ? 'direct' : 'interpreter'})`, () => {
      expect(prompt).toContain('<voice_call_started/>');
      expect(prompt).toContain('Call only `speak`');
      expect(prompt).toContain("wait for the user's reply");
      expect(prompt).toContain('use `speak` for audible replies');
      expect(prompt).toMatch(/every new message.*any tool other than `speak`.*first action must be a `speak` call/i);
      expect(prompt).toMatch(/before all other tool calls, never in parallel/i);
      expect(prompt).toContain('Check what completed before repeating an action');
      expect(prompt).toMatch(/never read out secrets or sensitive paths/i);
      expect(prompt).toContain('say every separator aloud');
      expect(prompt).not.toContain('/private/team');
      if (car) {
        expect(prompt).toContain('Android Auto');
        expect(prompt).toContain('Pimote, hang up');
      }
    });
  }
});
