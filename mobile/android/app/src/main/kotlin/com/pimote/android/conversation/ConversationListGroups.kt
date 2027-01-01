package com.pimote.android.conversation

import java.time.Instant

/**
 * Pure helper that groups conversations under their parent workspace, sorts
 * conversations by recency within each group, and sorts the groups by their
 * most-recent conversation.
 *
 * Mirrors `client/src/lib/conversation-list-groups.ts` so the Android in-app
 * contacts screen has the same layout rhythm as the PWA conversation list.
 */
data class ConversationWorkspaceGroup(
    val workspace: WorkspaceMeta,
    val conversations: List<ConversationMeta>,
    /** ISO-8601 UTC of the group's first conversation after recency sorting. */
    val lastModified: String,
)

/**
 * Build the list of workspace groups for display.
 *
 * - Empty workspaces ARE kept (unlike the PWA, which drops them). On mobile,
 *   the workspace header is the call-into-a-new-conversation affordance, so empty
 *   workspaces must remain visible.
 * - Conversations sort newest-first by `modified`, breaking ties on `created`
 *   then `conversationId` ascending.
 * - Groups sort newest-first by `lastModified`, breaking ties on
 *   `workspace.workspaceName` ascending. Empty groups have no `lastModified`;
 *   they sort to the bottom (epoch 0) and break ties alphabetically.
 */
fun buildConversationWorkspaceGroups(
    workspaces: List<WorkspaceMeta>,
    conversations: List<ConversationMeta>,
): List<ConversationWorkspaceGroup> {
    val byPath: Map<String, List<ConversationMeta>> = conversations.groupBy { it.workspacePath }
    val conversationComparator: Comparator<ConversationMeta> =
        compareByDescending<ConversationMeta> { parseTimestamp(it.modified) }
            .thenByDescending { parseTimestamp(it.created) }
            .thenBy { it.conversationId }

    val groups = workspaces.map { p ->
        val workspaceConversations = byPath[p.workspacePath].orEmpty()
        val sorted = workspaceConversations.sortedWith(conversationComparator)
        ConversationWorkspaceGroup(
            workspace = p,
            conversations = sorted,
            lastModified = sorted.firstOrNull()?.modified ?: "",
        )
    }

    val groupComparator: Comparator<ConversationWorkspaceGroup> =
        compareByDescending<ConversationWorkspaceGroup> { it.workspace.favorite }
            .thenByDescending { group ->
                maxOf(parseTimestamp(group.lastModified), group.workspace.lastActivityMs ?: 0L)
            }
            .thenBy { it.workspace.displayName }

    return groups.sortedWith(groupComparator)
}

private fun parseTimestamp(s: String): Long = try {
    Instant.parse(s).toEpochMilli()
} catch (_: Throwable) {
    0L
}
