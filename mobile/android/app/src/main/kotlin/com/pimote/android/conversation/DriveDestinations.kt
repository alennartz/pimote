package com.pimote.android.conversation

import com.pimote.android.call.ConversationTarget
import com.pimote.android.telephony.PhoneAccountRules

internal val driveWorkQueue = DriveDestination(ConversationTarget.WorkQueue, ConversationTarget.WorkQueue.NAME, null)

internal data class DriveDestination(val target: ConversationTarget, val title: String, val workspacePath: String?) {
    val conversationId get() = (target as? ConversationTarget.ExistingConversation)?.conversationId
    val dialUri get() = when (val target = target) {
        ConversationTarget.WorkQueue -> PhoneAccountRules.WORK_QUEUE_URI
        is ConversationTarget.ExistingConversation -> "pimote:" + PhoneAccountRules.conversationHandleId(target.conversationId)
        is ConversationTarget.NewConversationInWorkspace -> "pimote:" + PhoneAccountRules.workspaceHandleId(target.workspacePath)
    }

    fun callActionLabel(options: List<DriveOption>): String {
        if (target == ConversationTarget.WorkQueue) return ConversationTarget.WorkQueue.ACTION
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

internal fun CallDirectory.driveConversations(): List<DriveOption> = callableConversations.map {
    DriveOption(it.driveDestination(), it.driveBlocker())
}

internal fun CallDirectory.driveWorkspaces(): List<DriveOption> {
    if (!workspacesLoaded || workspaceLoadFailed) return emptyList()
    val choices = workspacesInCallOrder().map { DriveOption(newDestination(it.workspacePath, it.displayName)) }
    return managerToOpen?.let { choices + DriveOption(newDestination(it, "Manager")) } ?: choices
}

/** Revalidate the exact destination shown to the user, not the selected conversation on the server. */
internal fun CallDirectory.driveBlocker(destination: DriveDestination): String? {
    if (voiceSupported != true || (!profileLoaded && destination.target != ConversationTarget.WorkQueue)) {
        return "The call directory isn't ready."
    }
    return when (val target = destination.target) {
        ConversationTarget.WorkQueue -> null
        is ConversationTarget.ExistingConversation -> {
            val conversation = callableConversations.firstOrNull { it.conversationId == target.conversationId }
            when {
                conversation == null -> "This conversation is no longer available."
                conversation.driveDestination() != destination -> "This conversation changed. Choose it again."
                else -> conversation.driveBlocker()
            }
        }
        is ConversationTarget.NewConversationInWorkspace -> when {
            workspaceLoadFailed -> "Couldn’t load workspaces."
            !workspacesLoaded -> "Loading workspaces…"
            else -> {
                val current = driveWorkspaces().firstOrNull { it.destination.workspacePath == target.workspacePath }
                when {
                    current == null -> "This workspace is no longer available."
                    current.destination != destination -> "This workspace changed. Choose it again."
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
