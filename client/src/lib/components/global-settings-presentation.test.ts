import { describe, expect, it } from 'vitest';
import { globalSettingsPresentation } from './global-settings-presentation.js';
import type { GlobalSettingsPresentationInput } from './global-settings-presentation.js';

const input: GlobalSettingsPresentationInput = {
  viewport: 'desktop',
  path: '/agent/AGENTS.md',
  dirty: false,
};

describe('Global settings presentation', () => {
  it.each(['/agent/AGENTS.md', '/custom/instructions.markdown'])('uses Markdown for %s', (path) => {
    const view = globalSettingsPresentation({ ...input, path });
    expect(view.language).toBe('markdown');
  });

  it('uses JSON for the native config', () => {
    const view = globalSettingsPresentation({ ...input, path: '/xdg/pimote/config.json' });
    expect(view.language).toBe('json');
  });

  it('uses plain text for unrecognized file types', () => {
    const view = globalSettingsPresentation({ ...input, path: '/custom/preferences.txt' });
    expect(view.language).toBe('text');
  });

  it('uses Cancel and Save in the desktop footer', () => {
    const actions = globalSettingsPresentation({ ...input, dirty: true }).actions;
    expect(actions.placement).toBe('footer');
    expect(actions.closeLabel).toBe('Cancel');
    expect(actions.saveEnabled).toBe(true);
  });

  it('uses Close and Save in the mobile header', () => {
    const actions = globalSettingsPresentation({ ...input, viewport: 'mobile', dirty: true }).actions;
    expect(actions.placement).toBe('header');
    expect(actions.closeLabel).toBe('Close');
    expect(actions.saveEnabled).toBe(true);
  });

  it.each(['desktop', 'mobile'] as const)('disables Save for a clean tab on %s', (viewport) => {
    expect(globalSettingsPresentation({ ...input, viewport }).actions.saveEnabled).toBe(false);
  });
});
