import AudioLines from '@lucide/svelte/icons/audio-lines';
import Boxes from '@lucide/svelte/icons/boxes';
import Brain from '@lucide/svelte/icons/brain';
import Cable from '@lucide/svelte/icons/cable';
import Cpu from '@lucide/svelte/icons/cpu';
import FolderOpen from '@lucide/svelte/icons/folder-open';
import Globe from '@lucide/svelte/icons/globe';
import Image from '@lucide/svelte/icons/image';
import Keyboard from '@lucide/svelte/icons/keyboard';
import MessagesSquare from '@lucide/svelte/icons/messages-square';
import PanelsTopLeft from '@lucide/svelte/icons/panels-top-left';
import Server from '@lucide/svelte/icons/server';
import Terminal from '@lucide/svelte/icons/terminal';
import Wrench from '@lucide/svelte/icons/wrench';

export type Scalar = string | number | boolean;
export interface Option {
  value: Scalar;
  label: string;
}

interface BaseField {
  key: string;
  label: string;
  hint: string;
  restart?: boolean;
}

export type Field = BaseField &
  (
    | { type: 'text' | 'paragraph' | 'provider' | 'model' | 'modelRef'; placeholder?: string }
    | { type: 'number'; placeholder: string; min: number; max?: number; unit?: string }
    | { type: 'switch'; fallback: boolean }
    | { type: 'list'; item: string; placeholder: string }
    | { type: 'choice'; fallback: Scalar; options: Array<Option> }
    | { type: 'theme' }
  );

export interface Section {
  title: string;
  icon: typeof Server;
  fields: Array<Field>;
}

function text(key: string, label: string, hint: string, placeholder?: string): Field {
  return { type: 'text', key, label, hint, placeholder };
}

function toggle(key: string, label: string, hint: string, fallback: boolean): Field {
  return { type: 'switch', key, label, hint, fallback };
}

function amount(key: string, label: string, hint: string, fallback: number | string, unit?: string, min = 0, max?: number): Field {
  return { type: 'number', key, label, hint, placeholder: String(fallback), unit, min, max };
}

function list(key: string, label: string, hint: string, item: string, placeholder: string): Field {
  return { type: 'list', key, label, hint, item, placeholder };
}

function choice(key: string, label: string, hint: string, fallback: Scalar, options: Array<[Scalar, string]>): Field {
  return { type: 'choice', key, label, hint, fallback, options: options.map(([value, label]) => ({ value, label })) };
}

const pimote: Array<Section> = [
  {
    title: 'General',
    icon: PanelsTopLeft,
    fields: [
      text('appName', 'App name', 'Name in browser tabs, on the home screen and when shared through federation.', 'Pimote'),
      { type: 'theme', key: 'defaultTheme', label: 'Default theme', hint: 'For profiles that follow the server default.' },
      toggle('updateCheck', 'Check for updates', 'Look for new Pimote releases on npm.', true),
    ],
  },
  {
    title: 'Workspaces',
    icon: FolderOpen,
    fields: [
      list('roots', 'Scan roots', 'Directories Pimote searches for workspaces.', 'scan root', '/srv/repos'),
      { ...text('managerRoot', 'Manager root', 'Dedicated working directory for Manager.', 'State directory / manager'), restart: true },
    ],
  },
  {
    title: 'Sessions',
    icon: MessagesSquare,
    fields: [
      { type: 'modelRef', key: 'recapModel', label: 'Recap model', hint: 'Model for session recaps. Append :level to set thinking effort.', placeholder: 'Session model' },
      {
        type: 'paragraph',
        key: 'sessionDoneCriteria',
        label: 'Completion criteria',
        hint: 'Tell root agents when to mark a session done. Applies to new sessions.',
        placeholder: 'When requested work is complete with no plausible follow-ups, or the user says you’re done.',
      },
      amount('idleTimeout', 'Idle timeout', 'Time before Pimote closes an idle session.', 1_800_000, 'ms'),
      amount('bufferSize', 'Replay buffer', 'Events kept for reconnecting clients in each new session.', 1000, 'events', 1),
    ],
  },
  {
    title: 'Extensions & files',
    icon: Boxes,
    fields: [
      list(
        'personaExtensions',
        'Legacy persona extensions',
        'Load trusted Pi extensions only in legacy persona sessions. Does not apply to Agents.',
        'extension',
        '~/pi-tools/notes.ts',
      ),
      list('settingsFiles', 'Other settings files', 'Show these files in Settings next time it opens. Relative paths start at the config directory.', 'file', 'preferences.json'),
    ],
  },
  {
    title: 'Voice',
    icon: AudioLines,
    fields: [
      {
        type: 'modelRef',
        key: 'defaultInterpreterModel',
        label: 'Queue call model',
        hint: 'Used for calls about your work queue. Direct calls keep the session model. Accepts provider/model:level.',
        placeholder: 'Automatic',
      },
      text('voice.speechmuxSignalUrl', 'Signalling URL', 'Public WebSocket endpoint for voice calls.', 'wss://…'),
      text('voice.speechmuxLlmWsUrl', 'Voice model URL', 'Internal WebSocket endpoint for the language model.', 'ws://…'),
    ],
  },
  {
    title: 'Apps gateway',
    icon: Globe,
    fields: [
      text('apps.publicUrlTemplate', 'Public URL template', 'Include {slug} once in the hostname. Requires a Caddy admin URL.', 'https://{slug}.example.com'),
      text('apps.caddyAdminUrl', 'Caddy admin URL', 'Local HTTP endpoint for the gateway.', 'http://127.0.0.1:2019'),
      text('apps.caddyListen', 'Listen address', 'Where Caddy accepts App traffic.', '127.0.0.1:8080'),
      text('apps.caddyServerName', 'Server name', 'Name of the Caddy server that handles Apps.', 'pimote_apps'),
    ],
  },
  {
    title: 'Server',
    icon: Server,
    fields: [
      { ...amount('port', 'HTTP port', 'Port used by the Pimote server.', 3000, undefined, 0, 65_535), restart: true },
      text('vapidEmail', 'Push contact email', 'Contact for web push services. Manage VAPID keys in JSON.', 'pimote@localhost'),
    ],
  },
];

const delivery: Array<[string, string]> = [
  ['one-at-a-time', 'One at a time'],
  ['all', 'All at once'],
];

const pi: Array<Section> = [
  {
    title: 'Model & thinking',
    icon: Cpu,
    fields: [
      { type: 'provider', key: 'defaultProvider', label: 'Default provider', hint: 'Provider Pi uses at startup.', placeholder: 'Automatic' },
      { type: 'model', key: 'defaultModel', label: 'Default model', hint: 'Choose a model or enter its ID.', placeholder: 'Automatic' },
      choice('defaultThinkingLevel', 'Thinking level', 'Default reasoning effort for new sessions.', 'medium', [
        ['off', 'Off'],
        ['minimal', 'Minimal'],
        ['low', 'Low'],
        ['medium', 'Medium'],
        ['high', 'High'],
        ['xhigh', 'Extra high'],
        ['max', 'Maximum'],
      ]),
      choice('cacheWarming', 'Cache warming', 'Keep eligible prompt caches warm during runs or for up to 30 minutes between runs.', 'idle', [
        ['off', 'Off'],
        ['streaming', 'During runs'],
        ['idle', 'During and between runs'],
      ]),
    ],
  },
  {
    title: 'Interaction',
    icon: Keyboard,
    fields: [
      choice('steeringMode', 'Steering messages', 'Delivery of queued messages during a turn.', 'one-at-a-time', delivery),
      choice('followUpMode', 'Follow-up messages', 'Delivery of queued messages after a turn.', 'one-at-a-time', delivery),
    ],
  },
  {
    title: 'Sessions & context',
    icon: MessagesSquare,
    fields: [
      toggle('compaction.enabled', 'Automatic compaction', 'Summarize older messages as context fills up.', true),
      amount('compaction.reserveTokens', 'Context reserve', 'Compact when fewer tokens remain.', 16_384, 'tokens'),
      amount('compaction.keepRecentTokens', 'Recent context', 'Keep this much recent history unsummarized.', 20_000, 'tokens'),
      amount('branchSummary.reserveTokens', 'Branch summary reserve', 'Space for the prompt and response when summarizing a branch.', 16_384, 'tokens'),
    ],
  },
  {
    title: 'Tools & resources',
    icon: Wrench,
    fields: [
      choice('codemode.mode', 'Codemode', 'How tools are presented to the model.', 'on', [
        ['on', 'Alongside tools'],
        ['only', 'Codemode only'],
      ]),
      amount('codemode.inlineBudget', 'Inline tool budget', 'Space for tool declarations in the prompt.', 0, 'tokens'),
      list('defaultTools', 'Startup tools', 'Use +name or -name to change the defaults. An empty list disables built-in tools.', 'tool', '+grep'),
      list('packages', 'Packages', 'Install from npm, Git or a local directory.', 'package', 'npm:package-name'),
      list('extensions', 'Extensions', 'Trusted files and directories to load.', 'extension', '~/pi-tools/notes.ts'),
      list('skills', 'Skills', 'Additional skill paths and patterns.', 'path', 'skills/*'),
      list('prompts', 'Prompt templates', 'Additional template paths and patterns.', 'path', 'prompts/*'),
    ],
  },
  {
    title: 'Network & retries',
    icon: Cable,
    fields: [
      choice('transport', 'Transport', 'Preferred connection to supported providers.', 'auto', [
        ['auto', 'Automatic'],
        ['sse', 'Server-sent events'],
        ['websocket', 'WebSocket'],
        ['websocket-cached', 'Cached WebSocket'],
      ]),
      amount('httpIdleTimeoutMs', 'HTTP idle timeout', 'Time to wait for response data. Zero disables the timeout.', 300_000, 'ms'),
      amount('websocketConnectTimeoutMs', 'WebSocket timeout', 'Time to connect. Zero disables the timeout.', 15_000, 'ms'),
      toggle('retry.enabled', 'Automatic retries', 'Retry transient failures at the agent level.', true),
      amount('retry.maxRetries', 'Retry limit', 'Maximum retries per failure.', 3),
      amount('retry.baseDelayMs', 'Initial delay', 'Starting delay for exponential backoff.', 2000, 'ms'),
      amount('retry.maxAgentDelayMs', 'Maximum delay', 'Limit for agent retry delays.', 60_000, 'ms'),
      amount('retry.provider.timeoutMs', 'Provider timeout', 'Defaults to the HTTP idle timeout.', 'Inherited', 'ms'),
      amount('retry.provider.maxRetries', 'Provider retries', 'Additional retries before the agent handles a failure.', 0),
      amount('retry.provider.maxRetryDelayMs', 'Provider delay limit', 'Maximum server-requested delay. Zero disables the limit.', 60_000, 'ms'),
    ],
  },
  {
    title: 'Thinking budgets',
    icon: Brain,
    fields: ['Minimal', 'Low', 'Medium', 'High'].map((level) =>
      amount(`thinkingBudgets.${level.toLowerCase()}`, `${level} thinking`, 'Token budget for models that support it.', 'Built-in', 'tokens'),
    ),
  },
  {
    title: 'Images',
    icon: Image,
    fields: [
      toggle('images.autoResize', 'Resize images', 'Limit images to 2000 × 2000 pixels before sending.', true),
      toggle('images.blockImages', 'Block images', 'Prevent sending images to models.', false),
    ],
  },
  {
    title: 'Shell',
    icon: Terminal,
    fields: [
      text('shellPath', 'Shell path', 'Executable for shell commands.', 'Platform default'),
      text('shellCommandPrefix', 'Command prefix', 'Prepend this text to each shell command.'),
      list('npmCommand', 'Package command', 'Executable followed by one argument per entry.', 'entry', 'npm'),
    ],
  },
];

export const settingsSections = { pimote, pi };
