package com.pimote.android.call

import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.conversationDisplayName

internal fun callDisplayName(state: CallState, directory: CallDirectory): String? {
    val id = when (state) {
        is CallState.Dialing -> when (val target = state.target) {
            ConversationTarget.VoiceInterpreter -> return ConversationTarget.VoiceInterpreter.NAME
            is ConversationTarget.ExistingConversation -> target.conversationId
            is ConversationTarget.NewConversationInWorkspace -> return directory.workspaceLabel(target.workspacePath)
        }
        is CallState.Binding -> state.conversationId
        is CallState.Negotiating -> state.conversationId
        is CallState.Active -> state.conversationId
        is CallState.Ended -> state.conversationId
        CallState.Idle -> null
    }
    return directory.openConversations.firstOrNull { it.conversationId == id }?.let(::conversationDisplayName)
}
