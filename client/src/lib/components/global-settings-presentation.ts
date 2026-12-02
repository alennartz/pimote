import { inferLanguageFromPath } from '$lib/editor-language.js';

export interface GlobalSettingsPresentationInput {
  viewport: 'desktop' | 'mobile';
  path: string;
  dirty: boolean;
}

export interface GlobalSettingsPresentation {
  language: 'markdown' | 'json' | 'text';
  actions: { placement: 'header' | 'footer'; closeLabel: 'Close' | 'Cancel'; saveEnabled: boolean };
}

export function globalSettingsPresentation(input: GlobalSettingsPresentationInput): GlobalSettingsPresentation {
  const inferred = inferLanguageFromPath(input.path);
  const language = inferred === 'markdown' || inferred === 'json' ? inferred : 'text';
  const mobile = input.viewport === 'mobile';
  return {
    language,
    actions: { placement: mobile ? 'header' : 'footer', closeLabel: mobile ? 'Close' : 'Cancel', saveEnabled: input.dirty },
  };
}
