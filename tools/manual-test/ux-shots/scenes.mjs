export const scenes = {
  dashboard: async ({ browser }) => {
    await browser('press', 'Control+/');
    await browser('wait', '[data-workspace-path]');
  },

  conversation: async ({ turn, browser }) => {
    await turn(
      'What is in this repository?',
      `tool read {"path":"README.md"}
next
text "I checked the README. It names the project, but does not include setup instructions yet."
usage {"input":1850,"output":64,"cost":{"input":0.002,"output":0.001}}`,
    );
    await browser('wait', '--text', 'I checked the README.');
    await browser('wait', 'button[title="Send"]');
  },

  streaming: async ({ turn, browser }) => {
    await turn(
      'Suggest a layout for the conversation list.',
      `text ["Group conversations by workspace. Keep the active conversation at the top.\\n\\n", 300000, "Use the remaining space for recent conversations."]`,
    );
    await browser('wait', '--text', 'Group conversations by workspace.');
    await browser('wait', 'button[title="Steer"]');
  },

  dialog: async ({ turn, browser }) => {
    await turn(
      'Help me draft the release notes.',
      `tool test_input {"title":"Name this release","placeholder":"Release name"}
next
text "The draft is ready for review."`,
    );
    await browser('wait', '[role="dialog"] input[placeholder="Release name"]');
  },
};
