import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { PimoteTreeNode } from '../../shared/dist/index.js';

export type ConversationTreeNode = ReturnType<AgentSession['sessionManager']['getTree']>[number];

const TREE_PREVIEW_MAX_CHARS = 200;

function truncatePreview(value: string): string {
  if (value.length <= TREE_PREVIEW_MAX_CHARS) {
    return value;
  }
  return `${value.slice(0, TREE_PREVIEW_MAX_CHARS - 3)}...`;
}

function textFromEntryContent(content: unknown, separator = '\n'): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const blocks: ReadonlyArray<unknown> = content;
  return blocks
    .reduce<Array<string>>((textBlocks, block) => {
      if (!block || typeof block !== 'object') {
        return textBlocks;
      }
      if ('type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string') {
        textBlocks.push(block.text);
      }
      return textBlocks;
    }, [])
    .join(separator);
}

function conversationTextForEntry(entry: ConversationTreeNode['entry']): string | undefined {
  if (entry.type !== 'message') {
    return undefined;
  }
  const role = typeof entry.message.role === 'string' ? entry.message.role : undefined;
  if (role !== 'user' && role !== 'assistant') {
    return undefined;
  }
  const content = entry.message === undefined ? undefined : 'content' in entry.message ? entry.message.content : undefined;
  return textFromEntryContent(content, '\n\n');
}

function previewForEntry(entry: ConversationTreeNode['entry']): string {
  if (entry.type === 'message') {
    const content = entry.message === undefined ? undefined : 'content' in entry.message ? entry.message.content : undefined;
    const text = textFromEntryContent(content);
    return truncatePreview(text || entry.type);
  }

  if (entry.type === 'custom_message') {
    const text = textFromEntryContent(entry.content);
    return truncatePreview(text || entry.type);
  }

  if (entry.type === 'compaction' || entry.type === 'branch_summary') {
    const summary = typeof entry.summary === 'string' ? entry.summary : '';
    return truncatePreview(summary || entry.type);
  }

  if (entry.type === 'context_edit') {
    return entry.replacement === null ? 'prompt message omitted' : 'prompt message edited';
  }

  return entry.type;
}

/** Map pi SDK tree nodes without recursive traversal. */
export function mapTreeNodes(nodes: ReadonlyArray<ConversationTreeNode>): Array<PimoteTreeNode> {
  const mapped: Array<PimoteTreeNode> = [];
  const pending: Array<{ node: ConversationTreeNode; destination: Array<PimoteTreeNode> }> = [];

  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    pending.push({ node: nodes[i], destination: mapped });
  }

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) {
      continue;
    }
    const { node } = current;
    const timestamp = typeof node.entry.timestamp === 'string' ? node.entry.timestamp : new Date(0).toISOString();
    const conversationText = conversationTextForEntry(node.entry);
    const mappedNode: PimoteTreeNode = {
      id: node.entry.id,
      type: node.entry.type,
      role:
        node.entry.type === 'message'
          ? typeof node.entry.message.role === 'string'
            ? node.entry.message.role
            : undefined
          : 'role' in node.entry && typeof node.entry.role === 'string'
            ? node.entry.role
            : undefined,
      customType: 'customType' in node.entry && typeof node.entry.customType === 'string' ? node.entry.customType : undefined,
      preview: previewForEntry(node.entry),
      timestamp,
      children: [],
    };
    if (conversationText !== undefined) {
      mappedNode.conversationText = conversationText;
    }
    mappedNode.label = node.label;
    mappedNode.labelTimestamp = node.labelTimestamp;
    current.destination.push(mappedNode);

    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      pending.push({ node: node.children[i], destination: mappedNode.children });
    }
  }

  return mapped;
}

/** Serialize a tree response without recursive traversal in JSON.stringify. */
export function serializeTreeResponse(id: string, tree: Array<PimoteTreeNode>, currentLeafId: string | null): string {
  type Frame = { kind: 'array'; nodes: Array<PimoteTreeNode>; index: number } | { kind: 'close_node' };

  const chunks: Array<string> = ['{"id":', JSON.stringify(id), ',"success":true,"data":{"tree":['];
  const pending: Array<Frame> = [{ kind: 'array', nodes: tree, index: 0 }];

  while (pending.length > 0) {
    const frame = pending.at(-1);
    if (!frame) {
      throw new Error('Conversation tree serializer lost its pending frame');
    }
    if (frame.kind === 'close_node') {
      pending.pop();
      chunks.push('}');
      continue;
    }

    if (frame.index >= frame.nodes.length) {
      pending.pop();
      chunks.push(']');
      continue;
    }

    const node = frame.nodes[frame.index];
    frame.index += 1;
    if (frame.index > 1) {
      chunks.push(',');
    }

    chunks.push('{"id":', JSON.stringify(node.id), ',"type":', JSON.stringify(node.type));
    if (node.role !== undefined) {
      chunks.push(',"role":', JSON.stringify(node.role));
    }
    if (node.customType !== undefined) {
      chunks.push(',"customType":', JSON.stringify(node.customType));
    }
    chunks.push(',"preview":', JSON.stringify(node.preview));
    if (node.conversationText !== undefined) {
      chunks.push(',"conversationText":', JSON.stringify(node.conversationText));
    }
    chunks.push(',"timestamp":', JSON.stringify(node.timestamp));
    if (node.label !== undefined) {
      chunks.push(',"label":', JSON.stringify(node.label));
    }
    if (node.labelTimestamp !== undefined) {
      chunks.push(',"labelTimestamp":', JSON.stringify(node.labelTimestamp));
    }
    chunks.push(',"children":[');

    pending.push({ kind: 'close_node' }, { kind: 'array', nodes: node.children, index: 0 });
  }

  chunks.push(',"currentLeafId":', JSON.stringify(currentLeafId), '}}');
  return chunks.join('');
}
