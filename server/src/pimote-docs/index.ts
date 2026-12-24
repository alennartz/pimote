import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installationInfo } from '../installation.js';
import { PIMOTE_CONFIG_PATH } from '../paths.js';

/** Prompt section name. Pi renders it as the `<pimote-docs>` tag. */
export const PIMOTE_DOCS_SECTION = 'pimote-docs';

/** Package root, resolved from this module. Holds `docs/` and `packages/`. */
const PACKAGE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Shipped documentation files, relative to the package root, with the task each one serves. */
export const PIMOTE_DOC_FILES: ReadonlyArray<{ path: string; purpose: string }> = [
  {
    path: 'docs/shipped/markdown.md',
    purpose: 'Chat Markdown: diagrams, charts, metrics, timelines, maps, diffs, math, images, file links, interactive choices, rankings and what-ifs.',
  },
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
    purpose: 'Search the workspace tree, ask Manager, find missing workspaces, set scan roots, organize shortcuts and tags.',
  },
  {
    path: 'docs/shipped/tasks.md',
    purpose: 'Isolate parallel work, stack tasks, share checkouts, archive and restore worktrees.',
  },
  {
    path: 'docs/shipped/hubs.md',
    purpose: 'Group repositories in hubs or teams, change members, disband worktree hubs.',
  },
  {
    path: 'docs/shipped/sessions.md',
    purpose: 'Start, fork, archive or resume sessions; auto-advance, lock, park, review changes, share a browser or chat, catch up, team boards, push alerts and interrupted runs.',
  },
  {
    path: 'docs/shipped/recipes.md',
    purpose: 'Read before creating or restructuring repositories, hubs, personas, or teams.',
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

/** The Manager extension owns the complete section at the Manager root, regardless of hook order. */
export function registerManagerDocs(pi: ExtensionAPI): void {
  const install = installationInfo();
  const guidance = [
    pimoteDocsSection(),
    `- ${join(PACKAGE_ROOT, 'docs/shipped/onboarding.md')}: When asked to get started with Pimote, read this first. Invite users to ask you to customize Pi and Pimote, even if setup is complete. Check prerequisites, offer the full global my-pi package for subagents (verify in a fresh session), and help find repositories and choose scan roots. Each step is optional; ask before changes.`,
    `- ${join(PACKAGE_ROOT, 'docs/shipped/updates.md')}: Read before Pimote maintenance, updates or migration. Ask before changing or restarting the installation.`,
    `Running Pimote: ${JSON.stringify(install)}. Native config: ${PIMOTE_CONFIG_PATH}.`,
  ];
  if (install.distribution === 'npm') {
    guidance.push(
      'Existing npm updates are supported. Only during relevant Pimote maintenance, offer optional migration to the portable distribution. Check memory.md first; record a decline there and do not ask again unless the user brings it up.',
    );
  } else if (install.distribution === 'installer') {
    guidance.push('Update the desktop app by quitting Pimote and running the new OS installer. Do not use npm or the portable updater.');
  } else if (install.distribution === 'portable') {
    guidance.push('Use the listed launcher to stage portable updates. Never overwrite the running installation.');
  }
  pi.on('before_agent_start', (event) => {
    event.systemPromptOptions.sections[PIMOTE_DOCS_SECTION] = guidance.join('\n');
  });
}

/**
 * The pi `ExtensionFactory` that injects the documentation section into every
 * session. Same pattern as my-pi's `my-pi-docs`: a `before_agent_start` hook
 * sets one named section, and the path resolves from the running install.
 */
export function createPimoteDocsExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on('before_agent_start', (event) => {
      event.systemPromptOptions.sections[PIMOTE_DOCS_SECTION] ??= pimoteDocsSection();
    });
  };
}
