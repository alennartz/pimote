import AudioLines from '@lucide/svelte/icons/audio-lines';
import Bell from '@lucide/svelte/icons/bell';
import Boxes from '@lucide/svelte/icons/boxes';
import Brain from '@lucide/svelte/icons/brain';
import Cable from '@lucide/svelte/icons/cable';
import Cpu from '@lucide/svelte/icons/cpu';
import FolderOpen from '@lucide/svelte/icons/folder-open';
import Globe from '@lucide/svelte/icons/globe';
import Image from '@lucide/svelte/icons/image';
import Keyboard from '@lucide/svelte/icons/keyboard';
import MessagesSquare from '@lucide/svelte/icons/messages-square';
import Monitor from '@lucide/svelte/icons/monitor';
import PanelsTopLeft from '@lucide/svelte/icons/panels-top-left';
import RotateCw from '@lucide/svelte/icons/rotate-cw';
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
      text('appName', 'App name', 'Name in browser tabs and on the home screen.', 'Pimote'),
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
      list('personaExtensions', 'Persona extensions', 'Load trusted Pi extensions only in persona and team sessions.', 'extension', '~/pi-tools/notes.ts'),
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
        label: 'Interpreter model',
        hint: 'Voice interpreter for new sessions. Accepts provider/model:level.',
        placeholder: 'Automatic',
      },
      text('voice.speechmuxSignalUrl', 'Signalling URL', 'Public WebSocket endpoint for voice calls.', 'wss://…'),
      text('voice.speechmuxLlmWsUrl', 'Interpreter URL', 'Internal WebSocket endpoint for the language model.', 'ws://…'),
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
const detection: Array<[Scalar, string]> = [
  ['auto', 'Automatic'],
  [true, 'On'],
  [false, 'Off'],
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
      toggle('hideThinkingBlock', 'Hide thinking blocks', 'Hide reasoning in the Pi transcript.', false),
      list('enabledModels', 'Enabled models', 'Patterns for startup and model cycling. By default all available models are included.', 'pattern', 'provider/model-*'),
    ],
  },
  {
    title: 'Interaction',
    icon: Keyboard,
    fields: [
      choice('steeringMode', 'Steering messages', 'Delivery of queued messages during a turn.', 'one-at-a-time', delivery),
      choice('followUpMode', 'Follow-up messages', 'Delivery of queued messages after a turn.', 'one-at-a-time', delivery),
      choice('defaultProjectTrust', 'Project trust', 'Whether to load project resources when no decision has been saved.', 'ask', [
        ['ask', 'Ask first'],
        ['always', 'Always trust'],
        ['never', 'Never trust'],
      ]),
      choice('doubleEscapeAction', 'Double Escape', 'Action in an empty Pi editor.', 'tree', [
        ['tree', 'Open tree'],
        ['fork', 'Fork'],
        ['none', 'Do nothing'],
      ]),
      choice('treeFilterMode', 'Tree filter', 'Initial view when opening /tree.', 'default', [
        ['default', 'Default'],
        ['no-tools', 'Hide tools'],
        ['user-only', 'User messages'],
        ['labeled-only', 'Labeled only'],
        ['all', 'Everything'],
      ]),
      text('externalEditor', 'External editor', 'Command for the external editor shortcut.', '$VISUAL or $EDITOR'),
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
      toggle('branchSummary.skipPrompt', 'Skip branch prompt', 'Switch branches without asking for a summary.', false),
      choice('sessionShareDestination', 'Share destination', 'Where Pi sends transcripts shared with /share.', 'auto', [
        ['auto', 'Automatic'],
        ['gist', 'GitHub Gist'],
        ['radius', 'Radius'],
      ]),
      text('sessionDir', 'Session directory', 'Where Pi stores session history.', 'Agent session directory'),
    ],
  },
  {
    title: 'Tools & resources',
    icon: Wrench,
    fields: [
      toggle('enableSkillCommands', 'Skill commands', 'Make skills available as /skill:name commands.', true),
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
      list('themes', 'Theme files', 'Additional Pi terminal themes.', 'path', 'themes/*'),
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
      text('httpProxy', 'HTTP proxy', 'Proxy for Pi HTTP and HTTPS requests.', 'http://…'),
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
    title: 'Terminal',
    icon: Monitor,
    fields: [
      text('theme', 'Terminal theme', 'Built-in or custom Pi theme. Does not change Pimote.', 'system'),
      choice('tuiMode', 'Terminal mode', 'Layout of the Pi terminal interface.', 'fullscreen', [
        ['fullscreen', 'Fullscreen'],
        ['regular', 'Regular'],
      ]),
      choice('quietStartup', 'Startup output', 'What to show when Pi launches.', false, [
        [false, 'Full'],
        ['header', 'Header only'],
        [true, 'Quiet'],
      ]),
      choice('fullscreenExitOutput', 'Exit output', 'What remains after leaving fullscreen.', 'transcript', [
        ['transcript', 'Transcript'],
        ['resume-hint', 'Resume hint'],
      ]),
      choice('fullscreenScrollbar', 'Scrollbar', 'Show the fullscreen transcript scrollbar.', 'auto', [
        ['auto', 'Automatic'],
        ['always', 'Always'],
        ['hidden', 'Hidden'],
      ]),
      toggle('fullscreenCopyOnSelect', 'Copy on select', 'Copy selected text in fullscreen.', true),
      amount('fullscreenWheelScrollLines', 'Wheel scroll', 'Lines per scroll event in fullscreen.', 'Automatic', 'lines', 1, 100),
      choice('editorPaddingX', 'Editor padding', 'Horizontal spacing in terminal cells.', 0, [
        [0, 'None'],
        [1, '1 cell'],
        [2, '2 cells'],
        [3, '3 cells'],
      ]),
      choice('outputPad', 'Transcript padding', 'Horizontal spacing around messages and tool results.', 1, [
        [0, 'None'],
        [1, '1 cell'],
      ]),
      amount('autocompleteMaxVisible', 'Autocomplete results', 'Maximum number of visible suggestions.', 5, undefined, 3, 20),
      toggle('showHardwareCursor', 'Hardware cursor', 'Use the terminal cursor instead of drawing one.', false),
      toggle('terminal.clearOnShrink', 'Clear empty rows', 'Clear unused rows when the display shrinks.', false),
      toggle('terminal.showTerminalProgress', 'Terminal progress', 'Show progress in the terminal tab.', false),
      choice('terminal.hyperlinks', 'Hyperlinks', 'Override terminal link detection.', 'auto', detection),
      choice('terminal.trueColor', 'True color', 'Override 24-bit color detection.', 'auto', detection),
      choice('markdown.mermaid', 'Mermaid diagrams', 'When to render diagrams in Markdown.', 'streaming', [
        ['off', 'Off'],
        ['final', 'When complete'],
        ['streaming', 'While streaming'],
      ]),
    ],
  },
  {
    title: 'Images',
    icon: Image,
    fields: [
      toggle('images.autoResize', 'Resize images', 'Limit images to 2000 × 2000 pixels before sending.', true),
      toggle('images.blockImages', 'Block images', 'Prevent sending images to models.', false),
      toggle('terminal.showImages', 'Show inline images', 'Display images in supported terminals.', true),
      choice('terminal.images', 'Image protocol', 'Override terminal image detection.', 'auto', [
        ['auto', 'Automatic'],
        ['kitty', 'Kitty'],
        ['iterm2', 'iTerm2'],
        [false, 'Off'],
      ]),
      amount('terminal.imageWidthCells', 'Image width', 'Preferred terminal image width.', 60, 'cells', 1),
    ],
  },
  {
    title: 'Shell',
    icon: Terminal,
    fields: [
      text('shellPath', 'Shell path', 'Executable for shell commands.', 'Platform default'),
      text('shellCommandPrefix', 'Command prefix', 'Prepend this text to each shell command.'),
      list('npmCommand', 'Package command', 'Executable followed by one argument per entry.', 'entry', 'npm'),
      list('selfUpdateCommand', 'Update command', 'Executable and arguments for pi update.', 'entry', 'Command or argument'),
    ],
  },
  {
    title: 'Notices',
    icon: Bell,
    fields: [
      toggle('notices.cacheMisses', 'Cache misses', 'Notify when a large part of a prompt is billed again.', false),
      toggle('notices.cacheWarming', 'Cache warming costs', 'Show the cost of keeping prompt caches warm.', false),
      toggle('notices.compactionCosts', 'Compaction costs', 'Show costs of compactions and branch summaries.', false),
      toggle('notices.reasoningDrops', 'Dropped reasoning', 'Notify when a provider drops reasoning from a request.', false),
      toggle('warnings.anthropicExtraUsage', 'Anthropic extra usage', 'Warn when a subscription may incur additional charges.', true),
    ],
  },
  {
    title: 'Updates & privacy',
    icon: RotateCw,
    fields: [
      toggle('collapseChangelog', 'Condensed changelog', 'Show shorter release notes after updating Pi.', false),
      toggle('enableAnalytics', 'Share analytics', 'Opt in to Pi analytics during first-run setup.', false),
    ],
  },
];

export const settingsSections = { pimote, pi };
