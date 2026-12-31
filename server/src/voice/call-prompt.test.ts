import { describe, expect, it } from 'vitest';
import { callPrompt } from './call-prompt.js';

const cwd = '/private/team/Orchard';

describe.each([false, true])('voice calls (car: %s)', (car) => {
  const direct = callPrompt({ car, cwd, queue: false });
  const queue = callPrompt({ car, cwd, queue: true });

  it('only offers the focused item on a queue call', () => {
    expect(direct).not.toContain('focused item');
    expect(direct).toContain(car ? 'connected to Orchard' : 'Greet the user');
    expect(queue).toContain('focused item');
    expect(queue).not.toContain('Orchard');
  });

  it.each([direct, queue])('uses ordinary speech without changing identity or adding a queue workflow', (prompt) => {
    expect(prompt).toContain('<voice_call_started/>');
    expect(prompt).not.toMatch(/interpreter|`speak`|<work_queue>|pimote_\w+|\/private\/team/i);
    expect(prompt).toMatch(/before using tools/i);
    expect(prompt).toMatch(/delegate/i);
    expect(prompt).toMatch(/ask questions aloud/i);
    if (car) {
      expect(prompt).toContain('Android Auto');
      expect(prompt).toContain('Pimote, hang up');
    }
  });
});
