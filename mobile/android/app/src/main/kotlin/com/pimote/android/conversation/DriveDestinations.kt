package com.pimote.android.conversation

import com.pimote.android.call.ConversationTarget
import com.pimote.android.telephony.PhoneAccountRules

internal val driveInterpreter = DriveDestination(ConversationTarget.VoiceInterpreter, ConversationTarget.VoiceInterpreter.NAME, null)

internal data class DriveDestination(val target: ConversationTarget, val title: String, val workspacePath: String?) {
    val conversationId get() = (target as? ConversationTarget.ExistingConversation)?.conversationId
    val dialUri get() = when (val target = target) {
        ConversationTarget.VoiceInterpreter -> PhoneAccountRules.INTERPRETER_URI
        is ConversationTarget.ExistingConversation -> "pimote:" + PhoneAccountRules.conversationHandleId(target.conversationId)
        is ConversationTarget.NewConversationInWorkspace -> "pimote:" + PhoneAccountRules.workspaceHandleId(target.workspacePath)
    }

    fun callActionLabel(options: List<DriveOption>): String {
        if (target == ConversationTarget.VoiceInterpreter) return ConversationTarget.VoiceInterpreter.ACTION
        val sameName = options.map { it.destination }.filter { it.title == title }
        if (sameName.size < 2) return "Call $title"
        val sameWorkspace = sameName.count { it.workspacePath == workspacePath } > 1
        val disambiguator = if (sameWorkspace && conversationId != null) {
            "conversation ID $conversationId"
        } else {
            workspacePath
        }
        return "Call $title at $disambiguator"
    }
}

internal data class DriveOption(val destination: DriveDestination, val blocker: String? = null)

internal fun CallDirectory.driveConversations(): List<DriveOption> = callableConversations.filterNot { it.archived }.map {
    DriveOption(it.driveDestination(), it.driveBlocker())
}

internal fun CallDirectory.driveWorkspaces(): List<DriveOption> {
    if (!canStartNewCall || !workspacesLoaded || workspaceLoadFailed) return emptyList()
    return workspacesInCallOrder().map { DriveOption(newDestination(it.workspacePath, it.displayName)) }
}

/** Revalidate the exact destination shown to the user, not the selected conversation on the server. */
internal fun CallDirectory.driveBlocker(destination: DriveDestination): String? {
    if (voiceSupported != true || (!profileLoaded && destination.target != ConversationTarget.VoiceInterpreter)) {
        return "The call directory isn't ready."
    }
    return when (val target = destination.target) {
        ConversationTarget.VoiceInterpreter -> null
        is ConversationTarget.ExistingConversation -> {
            val conversation = callableConversations.firstOrNull { it.conversationId == target.conversationId && !it.archived }
            when {
                conversation == null -> "This conversation is no longer available."
                conversation.driveDestination() != destination -> "This conversation changed. Choose it again."
                else -> conversation.driveBlocker()
            }
        }
        is ConversationTarget.NewConversationInWorkspace -> when {
            !canStartNewCall -> "New conversations do not support voice calls."
            workspaceLoadFailed -> "Couldn’t load workspaces."
            !workspacesLoaded -> "Loading workspaces…"
            else -> {
                val path = target.workspacePath
                val title = newCallWorkspaces.firstOrNull { it.workspacePath == path }?.displayName
                when {
                    title == null -> "This workspace is no longer available."
                    newDestination(path, title) != destination -> "This workspace changed. Choose it again."
                    else -> null
                }
            }
        }
    }
}

private fun ConversationMeta.driveDestination() = DriveDestination(
    ConversationTarget.ExistingConversation(conversationId),
    name?.trim()?.takeIf(String::isNotEmpty) ?: "$workspaceName · Conversation ${conversationId.substringAfter('~').take(8)}",
    workspacePath,
)

private fun ConversationMeta.driveBlocker() = when {
    loading -> "Checking this conversation…"
    detailsUnavailable -> "Couldn’t verify this conversation."
    liveStatus == "working" -> "This conversation is working. Wait for it to finish or choose another destination."
    else -> null
}

private fun newDestination(path: String, title: String) = DriveDestination(
    ConversationTarget.NewConversationInWorkspace(path), title, path,
)
