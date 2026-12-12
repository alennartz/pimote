import { describe, it, expect } from 'vitest';
import { getSessionChipLabel, getWorkingDirectoryName, SESSION_CHIP_BUDGET } from './session-summary.js';

describe('getWorkingDirectoryName', () => {
  it('shows the last directory in an absolute path', () => {
    expect(getWorkingDirectoryName('/work/app/api')).toBe('api');
    expect(getWorkingDirectoryName('/work/app/api/')).toBe('api');
    expect(getWorkingDirectoryName('C:\\work\\api\\')).toBe('api');
    expect(getWorkingDirectoryName(String.raw`/work/has\backslash`)).toBe(String.raw`has\backslash`);
  });

  it('preserves filesystem roots and hides an unknown directory', () => {
    expect(getWorkingDirectoryName('/')).toBe('/');
    expect(getWorkingDirectoryName('C:\\')).toBe('C:\\');
    expect(getWorkingDirectoryName(null)).toBeNull();
    expect(getWorkingDirectoryName('')).toBeNull();
  });
});

describe('getSessionChipLabel', () => {
  it('shows a resolved name shorter than the budget as-is', () => {
    expect(getSessionChipLabel({ workspaceName: 'pimote', sessionName: 'Fix login', firstMessage: 'why does the socket drop after idle?' })).toBe('Fix login');
  });

  it('shows an explicit name up to the budget as-is', () => {
    expect(getSessionChipLabel({ workspaceName: 'pimote', sessionName: 'Fix login!!', firstMessage: 'why does the socket drop' })).toBe('Fix login!!');
    expect(getSessionChipLabel({ workspaceName: 'pimote', sessionName: 'Fix login!!!', firstMessage: 'why does the socket drop' })).toBe('Fix login!!!');
  });

  it('truncates a long explicit name instead of generating one from workspace and first message', () => {
    expect(
      getSessionChipLabel({
        workspaceName: 'pimote',
        sessionName: 'Investigate websocket flakiness',
        firstMessage: 'why does the socket drop after idle?',
      }),
    ).toBe('Investigate');
    expect(getSessionChipLabel({ workspaceName: 'pimote', extensionTitle: 'Investigate websocket flakiness' })).toBe('Investigate');
  });

  it('prefers extensionTitle over sessionName', () => {
    expect(getSessionChipLabel({ workspaceName: 'pimote', extensionTitle: 'Browser', sessionName: 'Fix login', firstMessage: 'why does the socket drop' })).toBe('Browser');
  });

  it('builds workspace name plus first-message prefix when there is no explicit name', () => {
    expect(getSessionChipLabel({ workspaceName: 'pimote', firstMessage: 'why does the socket drop after idle?' })).toBe('pimote-why d');
  });

  it('caps the constructed label at the budget', () => {
    const label = getSessionChipLabel({
      workspaceName: 'pimote',
      firstMessage: 'why does the socket drop after idle?',
    })!;
    expect(label.length).toBe(SESSION_CHIP_BUDGET);
  });

  it('uses the first message as the resolved name source when there is no explicit name', () => {
    expect(getSessionChipLabel({ workspaceName: 'pimote', firstMessage: 'why does the socket drop after idle?' })).toBe('pimote-why d');
    expect(getSessionChipLabel({ workspaceName: 'pimote', firstMessage: 'short' })).toBe('short');
  });

  it('trims a long workspace name to leave the message at least one character', () => {
    const label = getSessionChipLabel({
      workspaceName: 'my-awesome-project',
      firstMessage: 'why does the socket drop',
    })!;
    expect(label).toBe('my-awesome-w');
    expect(label.length).toBe(SESSION_CHIP_BUDGET);
  });

  it('falls back to the capped workspace name when there is no explicit name and no first message', () => {
    expect(getSessionChipLabel({ workspaceName: 'pimote' })).toBe('pimote');
    expect(getSessionChipLabel({ workspaceName: 'my-awesome-project' })).toBe('my-awesome-p');
  });

  it('falls back to the capped resolved name when there is no workspace name', () => {
    expect(getSessionChipLabel({ sessionName: 'Investigate websocket flakiness', firstMessage: 'why does the socket drop' })).toBe('Investigate');
  });

  it('returns null when there is nothing to show', () => {
    expect(getSessionChipLabel(null)).toBeNull();
    expect(getSessionChipLabel({})).toBeNull();
  });
});
