package com.pimote.android.conversation

internal fun CallDirectory.conversationsInCallOrder(): List<ConversationMeta> =
    callableConversations.sortedBy { it.conversationId != selectedConversationId }

internal fun CallDirectory.workspacesInCallOrder(): List<WorkspaceMeta> =
    newCallWorkspaces.sortedWith(
        compareByDescending<WorkspaceMeta> { it.favorite }
            .thenByDescending { it.activeConversationCount > 0 }
            .thenByDescending { it.lastActivityMs ?: 0L }
            .thenBy { it.displayName.lowercase() }
            .thenBy { it.workspacePath },
    )
