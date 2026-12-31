import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Prompt section name. Pi renders it as the `<pimote-docs>` tag. */
export const PIMOTE_DOCS_SECTION = 'pimote-docs';

/** Package root, resolved from this module. Holds `docs/` and `packages/`. */
const PACKAGE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Shipped documentation files, relative to the package root, with the task each one serves. */
export const PIMOTE_DOC_FILES: ReadonlyArray<{ path: string; purpose: string }> = [
  {
    path: 'packages/sdk/docs/authoring.md',
    purpose: 'Pimote extension host, factories, manifests, loading, registration, reload and diagnostics.',
  },
  {
    path: 'packages/sdk/docs/themes.md',
    purpose: 'Extension theme-file registration and the versioned paired palette format.',
  },
  {
    path: 'packages/sdk/docs/panels.md',
    purpose: 'Card data for the session panel: handle lifetime, colors, links, validation, and repaint on client claim.',
  },
  {
    path: 'packages/sdk/docs/activity.md',
    purpose: 'The reap-guard veto: when Pimote closes an idle session and how a responder holds it open.',
  },
  {
    path: 'packages/sdk/docs/workspaces.md',
    purpose: 'Workspace source contract: entry shapes, which facts Pimote owns, open hooks, and promised hubs.',
  },
  {
    path: 'packages/sdk/docs/subagents.md',
    purpose: 'The interactive subagent provider: registration, operations, placement, leases, and replay.',
  },
  {
    path: 'docs/shipped/workspaces.md',
    purpose: 'Search workspaces, ask Manager, configure roots, shortcuts and tags.',
  },
  {
    path: 'docs/shipped/tasks.md',
    purpose: 'Isolate parallel work, stack tasks, share checkouts, archive and restore worktrees.',
  },
  {
    path: 'docs/shipped/hubs.md',
    purpose: 'Group repositories, edit hubs or disband worktree hubs.',
  },
  {
    path: 'docs/shipped/agents.md',
    purpose: 'Agents, Team membership, mentions, workspace affinity and guest context.',
  },
  {
    path: 'docs/shipped/sessions.md',
    purpose: 'Session lifecycle, queue, changes, shared browser and chat, recaps, subagent boards, push alerts and interrupted runs.',
  },
  {
    path: 'docs/shipped/recipes.md',
    purpose: 'Read before creating repositories, hubs or Agent homes.',
  },
  {
    path: 'docs/shipped/settings.md',
    purpose: 'Customize defaults and completion criteria, edit global instructions and config, check when settings apply.',
  },
  {
    path: 'docs/shipped/themes.md',
    purpose: 'Theme files, catalog precedence, defaults, profile overrides, and PWA Appearance behavior.',
  },
  {
    path: 'docs/shipped/delivery.md',
    purpose: 'Host reports and offer downloads.',
  },
  {
    path: 'docs/shipped/static-reports.md',
    purpose: 'Design HTML reports and mockups.',
  },
  {
    path: 'docs/shipped/hosting.md',
    purpose: 'Hosting, reverse proxies, PWA installation, Android verification and sign-in.',
  },
  {
    path: 'docs/shipped/apps.md',
    purpose: 'Publish a durable App, configure Caddy and troubleshoot routes.',
  },
];

/** The `pimote-docs` section text: each file's absolute path and its purpose. */
export function pimoteDocsSection(root: string = PACKAGE_ROOT): string {
  const entries = PIMOTE_DOC_FILES.map((file) => `- ${join(root, file.path)}: ${file.purpose}`);
  return ['Pimote documentation ships with this installation. Read the file that matches your task before you act on it:', ...entries].join('\n');
}

const outputGuidance = `You are communicating through Pimote, a rich interactive Markdown interface, not a terminal.

Your replies can contain:
- Mermaid diagrams and flowcharts
- Charts, metrics, timelines and maps
- Interactive comparisons and what-if calculations
- Choices, rankings and grouping exercises
- Rendered diffs, equations, images and editable file links

Prefer native visualizations over ASCII art. Use interactive elements when they help the reader explore a decision or understand a tradeoff.

Before composing a reply that would benefit from any of these features, read ${join(PACKAGE_ROOT, 'docs/shipped/markdown.md')} for syntax and examples.`;

export function createPimoteDocsExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on('before_agent_start', (event) => {
      event.systemPromptOptions.sections.output = outputGuidance;
      event.systemPromptOptions.sections[PIMOTE_DOCS_SECTION] = pimoteDocsSection();
    });
  };
}
