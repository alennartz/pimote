<script lang="ts">
  import type { ResolvedTheme } from '@pimote/shared';

  let { theme }: { theme: ResolvedTheme } = $props();
</script>

<span class="preview-frame">
  <span
    class="theme-preview"
    style={`--preview-bg: ${theme.editor.surface.background}; --preview-fg: ${theme.editor.surface.foreground}; --preview-muted: ${theme.editor.surface['gutter-foreground']}; --preview-line: ${theme.ui.border}; --preview-surface: ${theme.ui['card-surface']}; --preview-raised: ${theme.ui['muted-surface']}; --preview-accent: ${theme.ui.primary}; --preview-keyword: ${theme.editor.syntax.keyword}; --preview-number: ${theme.editor.syntax['constant.numeric']}; --preview-comment: ${theme.editor.syntax.comment}`}
    aria-hidden="true"
  >
    <span class="theme-preview-toolbar"><i></i><i></i><i></i><span>Pimote</span></span>
    <span class="theme-preview-content">
      <span class="theme-preview-panel">
        <span class="theme-preview-row active"><b></b>Workspaces</span>
        <span class="theme-preview-row">Conversations</span>
      </span>
      <span class="theme-preview-editor"><span class="keyword">const</span> x = <span class="number">42</span>;<br /><span class="comment">// Ready</span></span>
    </span>
  </span>
</span>

<style>
  .preview-frame {
    display: block;
    width: 100%;
    container-type: inline-size;
  }
  .theme-preview {
    display: block;
    width: 100%;
    height: min(46cqi, 7rem);
    overflow: hidden;
    border: 1px solid var(--preview-line);
    border-radius: 0.5rem;
    color: var(--preview-fg);
    background: var(--preview-bg);
    font-size: min(4.8cqi, 0.65rem);
  }

  .theme-preview-toolbar {
    display: flex;
    align-items: center;
    gap: 0.45em;
    height: min(10cqi, 1.5rem);
    padding: 0 0.5rem;
    color: var(--preview-muted);
    background: var(--preview-raised);
    border-bottom: 1px solid var(--preview-line);
  }

  .theme-preview-toolbar i {
    width: 0.55em;
    height: 0.55em;
    border-radius: 50%;
    background: var(--preview-muted);
  }

  .theme-preview-toolbar span {
    margin-left: 0.25rem;
  }

  .theme-preview-content {
    display: grid;
    grid-template-columns: 1fr 1.1fr;
    height: calc(100% - min(10cqi, 1.5rem));
  }

  .theme-preview-panel {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    padding: 0.6em;
    color: var(--preview-muted);
    background: var(--preview-surface);
    border-right: 1px solid var(--preview-line);
  }

  .theme-preview-row {
    display: flex;
    align-items: center;
    gap: 0.45em;
    min-height: 1.5em;
    padding: 0.1rem 0.2rem;
    border-radius: 0.2rem;
  }

  .theme-preview-row.active {
    color: var(--preview-fg);
    background: color-mix(in srgb, var(--preview-accent) 16%, transparent);
  }

  .theme-preview-row b {
    width: 0.55em;
    height: 0.55em;
    border-radius: 0.1rem;
    background: var(--preview-accent);
  }

  .theme-preview-editor {
    padding: 0.65em;
    color: var(--preview-fg);
    background: var(--preview-bg);
    font:
      min(4.8cqi, 0.65rem)/1.7 ui-monospace,
      SFMono-Regular,
      Menlo,
      Consolas,
      monospace;
    white-space: nowrap;
  }

  .theme-preview-editor .keyword {
    color: var(--preview-keyword);
  }

  .theme-preview-editor .number {
    color: var(--preview-number);
  }

  .theme-preview-editor .comment {
    color: var(--preview-comment);
  }
</style>
