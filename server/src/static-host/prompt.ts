export const STATIC_HOST_TOOL_SNIPPET = 'Publish standalone HTML reports, mockups, and interactive pages.';

export const STATIC_HOST_TOOL_GUIDELINES = [
  'Images returned by read are already visible to the user in chat and can be opened full screen. Do not show them again or offer a download unless the user asks.',
  'To show a server image inline in chat, use ![description](file:///absolute/path/image.png) with URL-encoded paths. Keep the file available; no upload or hosting is needed.',
  'To link a server text file for editing in chat, use [filename](file:///absolute/path/filename) with a URL-encoded path. The link opens Pimote’s editor; Save writes to the original file.',
  'For a requested standalone report or a visual that needs a custom layout or interaction beyond pimote_render, use pimote_static_host.',
  'For UI/UX brainstorming, visual design exploration, or layout proposals, proactively use pimote_static_host to show high-fidelity mockups even without an explicit report request.',
  'For design alternatives, prefer showing mockups with pimote_static_host over describing them in prose or ASCII diagrams.',
  'For text answers, use chat rather than choosing pimote_static_host based on length alone.',
  'For reports or mockups routed to pimote_static_host, proceed without a separate permission request.',
  'After pimote_static_host publishes a report or mockup, keep chat to a one-to-three-sentence summary plus the card.',
  'Before authoring a pimote_static_host report or mockup, read the static report design guide listed in the <pimote-docs> section.',
  'Before using pimote_static_host, keep bundle files free of secrets and calls to services that require authentication.',
];

export const STATIC_HOST_TOOL_DESCRIPTION = [
  'Serve a local HTML/asset bundle verbatim, with source edits visible without rehosting, and return {slug,url}.',
  'An already-hosted folder returns its existing slug and URL without another registration, with alreadyHosted and a message in the result.',
  'Slug collisions change the returned slug for a different folder, while new registrations create a session card and request immediate browser navigation.',
].join(' ');

export const STATIC_HOST_REMOVE_TOOL_SNIPPET = 'Stop serving a hosted bundle that is no longer needed.';

export const STATIC_HOST_REMOVE_TOOL_DESCRIPTION = [
  'Unregister a hosted bundle owned by this session and remove its card, leaving source files intact.',
  'Returns {removed}, with false for unknown slugs or bundles owned by another session.',
].join(' ');
