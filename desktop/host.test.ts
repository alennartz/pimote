import { expect, test } from 'bun:test';
import { createHost, parseIntent } from './host';
import type { Backend } from './host';

function harness() {
  const log: Array<string> = [];
  const choices: Array<'cancel' | 'stop' | 'always'> = [];
  const windows: Array<{ requestClose(): Promise<void> }> = [];
  const exits = Promise.withResolvers<number>();
  const settings = { warn: true, attached: false, busy: true };
  const host = createHost({
    openLocal: async (): Promise<Backend> => {
      log.push('acquire');
      const url = 'http://127.0.0.1:8123/';
      if (settings.attached) {
        return { kind: 'connected', url };
      }
      return {
        kind: 'owned',
        url,
        exited: exits.promise,
        hasActiveWork: async () => settings.busy,
        stop: async () => {
          log.push('stop');
          exits.resolve(0);
        },
      };
    },
    warn: () => settings.warn,
    disableWarning: () => {
      settings.warn = false;
    },
    native: {
      open(url, requestClose) {
        log.push(`open ${url}`);
        windows.push({ requestClose });
        return {
          focus: () => {
            log.push('focus');
          },
          destroy: () => {
            log.push('destroy');
          },
        };
      },
      async confirmStop() {
        log.push('warn');
        return choices.shift() ?? 'cancel';
      },
      error() {
        log.push('error');
      },
      quit() {
        log.push('quit');
      },
    },
  });
  return { host, settings, log, choices, windows, exits };
}

test('desktop defaults to local, accepts explicit origins only', () => {
  expect(parseIntent([])).toBeNull();
  expect(parseIntent(['--connect', 'https://EXAMPLE.org:443'])).toBe('https://example.org/');
  for (const value of ['file:///tmp/example', 'javascript:alert(1)', 'https://user:pass@example.org/', 'https://example.org/other']) {
    expect(() => parseIntent(['--connect', value])).toThrow();
  }
  expect(() => parseIntent(['--server'])).toThrow();
});

test('concurrent launches and explicit URL aliases focus the same window', async () => {
  const { host, log } = harness();
  await Promise.all([host.open(null), host.open(null), host.open('http://127.0.0.1:8123')]);
  expect(log).toEqual(['acquire', 'open http://127.0.0.1:8123/', 'focus', 'focus']);
});

test('cancel quit leaves all windows intact; closing local alone stops only its server', async () => {
  const { host, windows, log, choices, settings } = harness();
  await host.open('https://remote.example');
  await host.open(null);
  await host.quit();
  expect(log).toEqual(['open https://remote.example/', 'acquire', 'open http://127.0.0.1:8123/', 'warn']);
  choices.push('always');
  await windows[1].requestClose();
  expect(settings.warn).toBe(false);
  expect(log).toContain('stop');
  expect(log).not.toContain('quit');
  await windows[0].requestClose();
  expect(log.at(-1)).toBe('quit');
});

test('discovered standalone service is not owned even when opened as local', async () => {
  const { host, settings, log } = harness();
  settings.attached = true;
  await host.open(null);
  await host.quit();
  expect(log).toEqual(['acquire', 'open http://127.0.0.1:8123/', 'destroy', 'quit']);
});

test('reverify a previously discovered service on local launch', async () => {
  const { host, settings, log } = harness();
  settings.attached = true;
  await host.open(null);
  settings.attached = false;
  await host.open(null);
  expect(log.filter((item) => item === 'acquire')).toHaveLength(2);
  expect(log).toContain('destroy');
});

test('a launch accepted during last-window close opens instead of quitting', async () => {
  const { host, windows, log } = harness();
  await host.open('https://remote.example');
  await Promise.all([windows[0].requestClose(), host.open(null)]);
  expect(log.at(-1)).toBe('open http://127.0.0.1:8123/');
  expect(log).not.toContain('quit');
});

test('unexpected child exit retires the dead window without closing other connections', async () => {
  const { host, log, exits } = harness();
  await host.open(null);
  await host.open('https://remote.example');
  exits.resolve(1);
  await exits.promise;
  await host.open('https://remote.example');
  expect(log).toContain('destroy');
  expect(log).toContain('error');
  expect(log.at(-1)).toBe('focus');
  expect(log).not.toContain('quit');
});
