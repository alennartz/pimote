export const editorTextRequest = $state({ conversationId: '', text: '', seq: 0 });

export function setEditorText(conversationId: string, text: string) {
  editorTextRequest.conversationId = conversationId;
  editorTextRequest.text = text;
  editorTextRequest.seq++;
}
