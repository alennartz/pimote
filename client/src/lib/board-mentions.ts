export const boardMention = /(?<!\S)(@[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)(?=$|\s|[,:;!?)\]}]|\.(?:$|\s))/gu;

export function boardRecipients(text: string, mentions?: ReadonlyArray<string>) {
  const recipients = new Map<string, ReadonlyArray<string>>();
  for (const [token] of text.matchAll(boardMention)) {
    const name = token.slice(1);
    if (name === 'all') {
      if (mentions?.length) {
        recipients.set(token, mentions);
      }
    } else if (!mentions || mentions.includes(name)) {
      recipients.set(token, [name]);
    }
  }
  return recipients;
}
