import Color from 'colorjs.io';
import type { DesignToken, ResolvedTheme, SyntaxScope, UiColorToken } from '../../shared/dist/index.js';
import { EDITOR_SURFACE_ROLES, editorPropertyName, REQUIRED_SYNTAX_ROOTS, SYNTAX_CHILDREN, SYNTAX_SCOPES, syntaxParentScope } from '../../shared/dist/index.js';

export type ThemeAuditSeverity = 'warning' | 'error';
export type ThemeAuditRelation = 'pair' | 'triple';

export interface ThemeMappingFinding {
  rule: string;
  path: string;
  message: string;
  severity: ThemeAuditSeverity;
}

interface ThemeAuditFindingBase {
  themeId: string;
  themeName: string;
  rule: string;
  relation: ThemeAuditRelation;
  relationship: string;
  severity: ThemeAuditSeverity;
}

export interface ThemeContrastFinding extends ThemeAuditFindingBase {
  metric: 'contrast';
  ratio: number;
  minimum: number;
  foreground: string;
  background: string;
}

export interface ThemeStateDistinctionFinding extends ThemeAuditFindingBase {
  metric: 'deltaE2000';
  relation: 'pair';
  deltaE: number;
  minimum: number;
  firstColor: string;
  secondColor: string;
}

export type ThemeAuditFinding = ThemeContrastFinding | ThemeStateDistinctionFinding;

export interface ThemeAuditReport {
  themeCount: number;
  findings: Array<ThemeAuditFinding>;
  warningCount: number;
  errorCount: number;
}

// These rules describe current component pairings. A token name alone does not create a contrast contract.
const UI_PAIR_RULES: ReadonlyArray<{
  rule: string;
  relationship: string;
  foreground: UiColorToken;
  background: UiColorToken;
  minimum: number;
}> = [
  { rule: 'ui.background', relationship: 'foreground on background', foreground: 'foreground', background: 'background', minimum: 4.5 },
  { rule: 'ui.card-surface', relationship: 'card-foreground on card-surface', foreground: 'card-foreground', background: 'card-surface', minimum: 4.5 },
  { rule: 'ui.popover-surface', relationship: 'popover-foreground on popover-surface', foreground: 'popover-foreground', background: 'popover-surface', minimum: 4.5 },
  { rule: 'ui.primary', relationship: 'primary-foreground on primary', foreground: 'primary-foreground', background: 'primary', minimum: 4.5 },
  { rule: 'ui.secondary-surface', relationship: 'secondary-foreground on secondary-surface', foreground: 'secondary-foreground', background: 'secondary-surface', minimum: 4.5 },
  { rule: 'ui.muted-surface', relationship: 'muted-foreground on muted-surface', foreground: 'muted-foreground', background: 'muted-surface', minimum: 3 },
  { rule: 'ui.accent-surface', relationship: 'accent-foreground on accent-surface', foreground: 'accent-foreground', background: 'accent-surface', minimum: 4.5 },
  { rule: 'ui.sidebar', relationship: 'sidebar-foreground on sidebar', foreground: 'sidebar-foreground', background: 'sidebar', minimum: 4.5 },
  {
    rule: 'ui.sidebar-primary',
    relationship: 'sidebar-primary-foreground on sidebar-primary',
    foreground: 'sidebar-primary-foreground',
    background: 'sidebar-primary',
    minimum: 4.5,
  },
  { rule: 'ui.sidebar-accent', relationship: 'sidebar-accent-foreground on sidebar-accent', foreground: 'sidebar-accent-foreground', background: 'sidebar-accent', minimum: 4.5 },
  { rule: 'ui.avatar', relationship: 'avatar-fg on avatar-bg', foreground: 'avatar-fg', background: 'avatar-bg', minimum: 3 },
  { rule: 'ui.link-background', relationship: 'link on background', foreground: 'link', background: 'background', minimum: 4.5 },
  { rule: 'ui.link-sunken', relationship: 'link on surface-sunken', foreground: 'link', background: 'surface-sunken', minimum: 4.5 },
];

const STATUS_TEXT_ROLES: ReadonlyArray<{ role: UiColorToken; label: string }> = [
  { role: 'status-active', label: 'active' },
  { role: 'status-streaming', label: 'streaming' },
  { role: 'status-connected', label: 'connected' },
  { role: 'status-error', label: 'error' },
  { role: 'status-reconnecting', label: 'reconnecting' },
];

const SELECTED_CONVERSATION_ICON_ROLES: ReadonlyArray<{ role: UiColorToken; label: string }> = [
  { role: 'status-streaming-on-primary', label: 'streaming' },
  { role: 'status-reconnecting-on-primary', label: 'needs-attention' },
];

const MUTUALLY_EXCLUSIVE_STATE_COLOR_GROUPS: ReadonlyArray<{
  rule: string;
  context: string;
  surface: UiColorToken;
  luminanceStateId?: string;
  minimumLuminanceContrast?: number;
  states: ReadonlyArray<{ id: string; label: string; role: UiColorToken }>;
}> = [
  {
    rule: 'ui.conversation-chip.unselected',
    context: 'unselected conversation chip',
    surface: 'secondary-surface',
    states: [
      { id: 'idle', label: 'idle', role: 'secondary-foreground' },
      { id: 'streaming', label: 'streaming', role: 'status-streaming' },
      { id: 'attention', label: 'needs-attention', role: 'status-reconnecting' },
    ],
  },
  {
    rule: 'ui.conversation-chip.selected',
    context: 'selected conversation chip',
    surface: 'primary',
    luminanceStateId: 'attention',
    minimumLuminanceContrast: 1.5,
    states: [
      { id: 'idle', label: 'idle', role: 'primary-foreground' },
      { id: 'streaming', label: 'streaming', role: 'status-streaming-on-primary' },
      { id: 'attention', label: 'needs-attention', role: 'status-reconnecting-on-primary' },
    ],
  },
  {
    rule: 'ui.connection-state',
    context: 'connection status indicator',
    surface: 'background',
    states: [
      { id: 'connected', label: 'connected', role: 'status-connected' },
      { id: 'syncing', label: 'syncing', role: 'status-active' },
      { id: 'reconnecting', label: 'reconnecting', role: 'status-reconnecting' },
      { id: 'error', label: 'error', role: 'status-error' },
    ],
  },
  {
    rule: 'ui.call-state',
    context: 'call state indicator',
    surface: 'background',
    states: [
      { id: 'listening', label: 'listening', role: 'status-active' },
      { id: 'thinking', label: 'thinking', role: 'status-reconnecting' },
      { id: 'speaking', label: 'speaking', role: 'status-connected' },
    ],
  },
];

const DIFF_ROLES: ReadonlyArray<{ role: SyntaxScope; label: string; background?: 'addition' | 'deletion' }> = [
  { role: 'markup.inserted', label: 'inserted', background: 'addition' },
  { role: 'markup.deleted', label: 'deleted', background: 'deletion' },
  { role: 'markup.changed', label: 'changed' },
];

function uiToken(role: UiColorToken): DesignToken {
  return `ui.${role}`;
}

/** Every foreground and background token pair the audit compares. */
export function auditedTokenPairs(): ReadonlyArray<{ rule: string; foreground: DesignToken; background: DesignToken }> {
  return UI_PAIR_RULES.map((rule) => ({ rule: rule.rule, foreground: uiToken(rule.foreground), background: uiToken(rule.background) }));
}

/** Every group of mutually exclusive state roles the audit compares. */
export function auditedStateGroups(): ReadonlyArray<{ rule: string; surface: DesignToken; states: ReadonlyArray<DesignToken> }> {
  return MUTUALLY_EXCLUSIVE_STATE_COLOR_GROUPS.map((group) => ({ rule: group.rule, surface: uiToken(group.surface), states: group.states.map((state) => uiToken(state.role)) }));
}

const COLOR_SPACE = 'oklch';
const STATUS_TINT_AMOUNT = 0.1;
const ANSI_TEXT_MINIMUM = 2;
const SURFACE_SEPARATION_MINIMUM = 1.2;
const STATE_COLOR_DIFFERENCE_MINIMUM = 10;
const CHIP_ICON_ERROR_THRESHOLD = 1.5;

const DIFF_MAPPING_CONTRACTS = [
  { rule: 'mapping.editor.diff.addition-background', token: '--pimote-editor-diff-addition-background' },
  { rule: 'mapping.editor.diff.deletion-background', token: '--pimote-editor-diff-deletion-background' },
] as const;

/** Every editor theme property the client can read from a resolved theme. */
export function declaredEditorProperties(): ReadonlySet<string> {
  return new Set([...SYNTAX_SCOPES, ...EDITOR_SURFACE_ROLES].map((token) => editorPropertyName(token)));
}

const CLIENT_CSS_PATH = 'client/src/lib/highlight-theme.css';
const CLIENT_THEME_PROPERTY = /--pimote-editor-([a-z0-9-]+)/g;

/**
 * Check that the chat code-block stylesheet reaches the theme through declared
 * editor properties. A property that no scope or surface role produces would
 * silently fall back to its CSS default.
 */
export function auditClientMappings(highlightThemeCss: string, declaredProperties: ReadonlySet<string>): Array<ThemeMappingFinding> {
  const findings: Array<ThemeMappingFinding> = DIFF_MAPPING_CONTRACTS.flatMap(({ rule, token }) =>
    !highlightThemeCss.includes(token)
      ? [
          {
            rule,
            path: CLIENT_CSS_PATH,
            message: `diff background must use the dedicated ${token} role`,
            severity: 'error' as const,
          },
        ]
      : [],
  );
  const referenced = new Set([...highlightThemeCss.matchAll(CLIENT_THEME_PROPERTY)].map((match) => match[0]));
  for (const property of referenced) {
    if (declaredProperties.has(property)) {
      continue;
    }
    findings.push({
      rule: `mapping.editor.${property.slice('--pimote-editor-'.length)}`,
      path: CLIENT_CSS_PATH,
      message: `${property} is not an editor theme property`,
      severity: 'error',
    });
  }
  return findings;
}

type ThreeCoordinates = [number, number, number];

function coordinates(color: Color): ThreeCoordinates {
  const [first, second, third] = color.coords;
  return [first ?? 0, second ?? 0, third ?? 0];
}

function opaqueColor(value: string, backdrop: Color | string = '#000000'): Color {
  const color = new Color(value).to('srgb');
  const alpha = color.alpha ?? 1;
  const colorCoords = coordinates(color);
  if (alpha >= 1) {
    return new Color('srgb', colorCoords);
  }
  const base = typeof backdrop === 'string' ? opaqueColor(backdrop) : backdrop.to('srgb');
  const baseCoords = coordinates(base);
  return new Color('srgb', [
    colorCoords[0] * alpha + baseCoords[0] * (1 - alpha),
    colorCoords[1] * alpha + baseCoords[1] * (1 - alpha),
    colorCoords[2] * alpha + baseCoords[2] * (1 - alpha),
  ]);
}

function contrastRatio(foreground: string, background: string, backdrop: string): number {
  const opaqueBackground = opaqueColor(background, backdrop);
  const opaqueForeground = opaqueColor(foreground, opaqueBackground);
  return opaqueForeground.contrast(opaqueBackground, 'WCAG21');
}

function alphaColor(value: string, alpha: number): string {
  const color = new Color(value).to('srgb');
  color.alpha = alpha;
  return color.toString();
}

function mixOklch(base: string, overlay: string, amount: number): string {
  const baseColor = new Color(base).to(COLOR_SPACE);
  const overlayColor = new Color(overlay).to(COLOR_SPACE);
  const baseCoords = coordinates(baseColor);
  const overlayCoords = coordinates(overlayColor);
  return new Color(COLOR_SPACE, [
    baseCoords[0] * (1 - amount) + overlayCoords[0] * amount,
    baseCoords[1] * (1 - amount) + overlayCoords[1] * amount,
    baseCoords[2] * (1 - amount) + overlayCoords[2] * amount,
  ]).toString();
}

function severityFor(ratio: number, minimum: number): ThemeAuditSeverity {
  return ratio < 3 || minimum < 3 ? 'error' : 'warning';
}

function addFinding(
  findings: Array<ThemeAuditFinding>,
  theme: ResolvedTheme,
  rule: string,
  relation: ThemeAuditRelation,
  relationship: string,
  foreground: string,
  background: string,
  backdrop: string,
  minimum: number,
  severityOverride?: ThemeAuditSeverity,
): void {
  const ratio = contrastRatio(foreground, background, backdrop);
  if (ratio >= minimum) {
    return;
  }
  findings.push({
    themeId: theme.id,
    themeName: theme.name,
    rule,
    relation,
    relationship,
    metric: 'contrast',
    ratio,
    minimum,
    foreground,
    background,
    severity: severityOverride ?? severityFor(ratio, minimum),
  });
}

function auditPair(
  findings: Array<ThemeAuditFinding>,
  theme: ResolvedTheme,
  rule: string,
  relationship: string,
  foreground: string,
  background: string,
  minimum: number,
  backdrop: string,
  severityOverride?: ThemeAuditSeverity,
): void {
  addFinding(findings, theme, rule, 'pair', relationship, foreground, background, backdrop, minimum, severityOverride);
}

function auditMutuallyExclusiveStateColors(findings: Array<ThemeAuditFinding>, theme: ResolvedTheme): void {
  for (const group of MUTUALLY_EXCLUSIVE_STATE_COLOR_GROUPS) {
    for (let firstIndex = 0; firstIndex < group.states.length; firstIndex += 1) {
      const first = group.states[firstIndex];
      if (!first) {
        continue;
      }
      for (let secondIndex = firstIndex + 1; secondIndex < group.states.length; secondIndex += 1) {
        const second = group.states[secondIndex];
        if (!second) {
          continue;
        }
        const firstColor = opaqueColor(theme.ui[first.role], theme.ui[group.surface]);
        const secondColor = opaqueColor(theme.ui[second.role], theme.ui[group.surface]);
        const deltaE = firstColor.deltaE(secondColor, '2000');
        if (deltaE < STATE_COLOR_DIFFERENCE_MINIMUM) {
          findings.push({
            themeId: theme.id,
            themeName: theme.name,
            rule: `${group.rule}.${first.id}-vs-${second.id}`,
            relation: 'pair',
            relationship: `${first.label} vs ${second.label} on ${group.context}`,
            metric: 'deltaE2000',
            deltaE,
            minimum: STATE_COLOR_DIFFERENCE_MINIMUM,
            firstColor: theme.ui[first.role],
            secondColor: theme.ui[second.role],
            severity: 'error',
          });
        }
        if (
          group.minimumLuminanceContrast !== undefined &&
          group.luminanceStateId &&
          (first.id === group.luminanceStateId || second.id === group.luminanceStateId) &&
          firstColor.contrast(secondColor, 'WCAG21') < group.minimumLuminanceContrast
        ) {
          auditPair(
            findings,
            theme,
            `${group.rule}.${first.id}-vs-${second.id}.luminance`,
            `${first.label} vs ${second.label} luminance separation on ${group.context}`,
            firstColor.toString(),
            secondColor.toString(),
            group.minimumLuminanceContrast,
            theme.ui[group.surface],
          );
        }
      }
    }
  }
}

function auditSyntax(findings: Array<ThemeAuditFinding>, theme: ResolvedTheme, role: SyntaxScope): void {
  const foreground = theme.editor.syntax[role];
  const editorBackground = theme.editor.surface.background;
  auditPair(findings, theme, `editor.syntax.${role}`, `${role} on editor background`, foreground, editorBackground, 3, editorBackground);
}

function auditTheme(theme: ResolvedTheme): Array<ThemeAuditFinding> {
  const findings: Array<ThemeAuditFinding> = [];
  const surface = theme.editor.surface;
  const syntax = theme.editor.syntax;
  const ui = theme.ui;

  auditPair(findings, theme, 'editor.body', 'editor foreground on background', surface.foreground, surface.background, 4.5, surface.background);
  auditPair(findings, theme, 'editor.code-surface', 'editor foreground on sunken code surface', surface.foreground, ui['surface-sunken'], 4.5, ui.background);
  auditPair(findings, theme, 'editor.selection', 'selection foreground on selection', surface['selection-foreground'], surface.selection, 4.5, surface.background);
  auditPair(findings, theme, 'editor.matching-bracket', 'editor foreground on matching bracket', surface.foreground, surface['matching-bracket'], 3, surface.background);
  auditPair(findings, theme, 'editor.search-match-marker', 'search highlight against editor background', surface['search-match'], surface.background, 1.2, surface.background);

  for (const root of REQUIRED_SYNTAX_ROOTS) {
    auditSyntax(findings, theme, root);
  }
  for (const child of SYNTAX_CHILDREN) {
    if (DIFF_ROLES.some(({ role }) => role === child)) {
      continue;
    }
    if (syntax[child] === syntax[syntaxParentScope(child)]) {
      continue;
    }
    auditSyntax(findings, theme, child);
  }

  for (const { role, label, background } of DIFF_ROLES) {
    const foreground = syntax[role];
    auditPair(findings, theme, `editor.diff.${label}`, `${label} on editor background`, foreground, surface.background, 4.5, surface.background);
    if (background) {
      const diffBackground = background === 'addition' ? surface['diff-addition-background'] : surface['diff-deletion-background'];
      auditPair(
        findings,
        theme,
        `editor.diff-background.${background}`,
        `${background} diff surface against editor background`,
        diffBackground,
        surface.background,
        SURFACE_SEPARATION_MINIMUM,
        surface.background,
      );
      auditPair(findings, theme, `editor.diff.${label}`, `${label} on ${background} diff surface`, foreground, diffBackground, 4.5, surface.background);
    }
  }

  for (const rule of UI_PAIR_RULES) {
    auditPair(findings, theme, rule.rule, rule.relationship, ui[rule.foreground], ui[rule.background], rule.minimum, ui.background);
  }
  auditMutuallyExclusiveStateColors(findings, theme);
  auditPair(
    findings,
    theme,
    'ui.error-callout',
    'error-foreground on assistant error surface',
    ui['error-foreground'],
    mixOklch(ui.background, ui['error-surface'], 0.55),
    4.5,
    ui.background,
  );
  auditPair(
    findings,
    theme,
    'ui.skill-callout',
    'skill-foreground on skill surface',
    ui['skill-foreground'],
    mixOklch(ui.background, ui['skill-surface'], 0.5),
    4.5,
    ui.background,
  );
  auditPair(
    findings,
    theme,
    'ui.custom-callout',
    'custom-foreground on custom surface',
    ui['custom-foreground'],
    mixOklch(ui.background, ui['custom-surface'], 0.5),
    4.5,
    ui.background,
  );
  auditPair(findings, theme, 'ui.link-skill', 'link on skill surface', ui.link, mixOklch(ui.background, ui['skill-surface'], 0.5), 4.5, ui.background);
  auditPair(findings, theme, 'ui.link-custom', 'link on custom surface', ui.link, mixOklch(ui.background, ui['custom-surface'], 0.5), 4.5, ui.background);
  for (const { role, label } of STATUS_TEXT_ROLES) {
    const tintedSurface = mixOklch(ui.background, ui[role], STATUS_TINT_AMOUNT);
    auditPair(findings, theme, `ui.status.${label}`, `foreground on ${label} status tint`, ui.foreground, tintedSurface, 4.5, ui.background);
  }
  for (const { role, label } of SELECTED_CONVERSATION_ICON_ROLES) {
    const ratio = contrastRatio(ui[role], ui.primary, ui.background);
    const severity: ThemeAuditSeverity = ratio < CHIP_ICON_ERROR_THRESHOLD ? 'error' : 'warning';
    auditPair(findings, theme, `ui.conversation-chip.${label}`, `${label} icon on selected conversation chip`, ui[role], ui.primary, 3, ui.background, severity);
  }

  auditPair(
    findings,
    theme,
    'ui.menu-item-hover',
    'menu hover surface against regular menu item surface',
    ui['accent-surface'],
    ui['popover-surface'],
    SURFACE_SEPARATION_MINIMUM,
    ui.background,
  );
  auditPair(
    findings,
    theme,
    'ui.button.primary-hover',
    'primary button hover surface against regular primary surface',
    ui.primary,
    alphaColor(ui.primary, 0.8),
    SURFACE_SEPARATION_MINIMUM,
    ui.background,
  );
  auditPair(
    findings,
    theme,
    'ui.button.secondary-hover',
    'secondary button hover surface against regular secondary surface',
    ui['surface-hover'],
    ui['secondary-surface'],
    SURFACE_SEPARATION_MINIMUM,
    ui.background,
  );
  auditPair(
    findings,
    theme,
    'ui.button.ghost-hover',
    'ghost button hover surface against regular page surface',
    ui['surface-hover'],
    ui.background,
    SURFACE_SEPARATION_MINIMUM,
    ui.background,
  );
  const outlineButtonSurface = theme.colorScheme === 'dark' ? alphaColor(ui['input-border'], 0.3) : ui.background;
  const outlineButtonHoverSurface = theme.colorScheme === 'dark' ? ui['input-border'] : ui['surface-hover'];
  auditPair(
    findings,
    theme,
    'ui.button.outline-hover',
    'outline button hover surface against regular outline surface',
    outlineButtonHoverSurface,
    outlineButtonSurface,
    SURFACE_SEPARATION_MINIMUM,
    ui.background,
  );

  const terminalSurfaces = [
    ['bash', mixOklch(ui.background, ui['skill-surface'], 0.52)],
    ['extension-status', mixOklch(ui.background, ui['muted-surface'], 0.5)],
  ] as const;
  for (const [context, background] of terminalSurfaces) {
    for (const [role, foreground] of Object.entries<string>(theme.editor.terminal)) {
      auditPair(findings, theme, `terminal.${context}.${role}`, `${role} on ${context} background`, foreground, background, ANSI_TEXT_MINIMUM, ui.background);
    }
  }

  return findings;
}

export function auditThemes(themes: ReadonlyArray<ResolvedTheme>): ThemeAuditReport {
  const findings = themes.flatMap((theme) => auditTheme(theme));
  return {
    themeCount: themes.length,
    findings,
    warningCount: findings.filter((finding) => finding.severity === 'warning').length,
    errorCount: findings.filter((finding) => finding.severity === 'error').length,
  };
}

export function formatThemeAudit(report: ThemeAuditReport): string {
  const lines = [`Theme audit: ${report.themeCount} theme${report.themeCount === 1 ? '' : 's'}`, `Violations: ${report.errorCount} errors, ${report.warningCount} warnings`];
  if (report.findings.length === 0) {
    return [...lines, 'No audit violations.'].join('\n');
  }

  const byTheme = new Map<string, Array<ThemeAuditFinding>>();
  for (const finding of report.findings) {
    const themeFindings = byTheme.get(finding.themeId) ?? [];
    themeFindings.push(finding);
    byTheme.set(finding.themeId, themeFindings);
  }
  for (const findings of byTheme.values()) {
    lines.push('', `${findings[0].themeName} (${findings[0].themeId})`);
    for (const finding of findings) {
      const measurement =
        finding.metric === 'contrast'
          ? `${finding.ratio.toFixed(2)}:1 (minimum ${finding.minimum.toFixed(1)}:1)`
          : `${finding.deltaE.toFixed(1)} ΔE2000 (minimum ${finding.minimum.toFixed(1)})`;
      lines.push(`  ${finding.severity.toUpperCase()} ${finding.rule}: ${finding.relationship} is ${measurement}`);
    }
  }
  return lines.join('\n');
}
