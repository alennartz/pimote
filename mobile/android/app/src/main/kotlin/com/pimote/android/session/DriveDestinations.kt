package com.pimote.android.session

import com.pimote.android.call.SessionTarget
import com.pimote.android.telephony.PhoneAccountRules

internal val driveInterpreter = DriveDestination(SessionTarget.VoiceInterpreter, SessionTarget.VoiceInterpreter.NAME, null)

internal data class DriveDestination(val target: SessionTarget, val title: String, val workspacePath: String?) {
    val sessionId get() = (target as? SessionTarget.ExistingSession)?.sessionId
    val dialUri get() = when (val target = target) {
        SessionTarget.VoiceInterpreter -> PhoneAccountRules.INTERPRETER_URI
        is SessionTarget.ExistingSession -> "pimote:" + PhoneAccountRules.sessionHandleId(target.sessionId)
        is SessionTarget.NewSessionInWorkspace -> "pimote:" + PhoneAccountRules.workspaceHandleId(target.workspacePath)
    }

    fun callActionLabel(options: List<DriveOption>): String {
        if (target == SessionTarget.VoiceInterpreter) return SessionTarget.VoiceInterpreter.ACTION
        val sameName = options.map { it.destination }.filter { it.title == title }
        if (sameName.size < 2) return "Call $title"
        val sameWorkspace = sameName.count { it.workspacePath == workspacePath } > 1
        val disambiguator = if (sameWorkspace && sessionId != null) {
            "session ID $sessionId"
        } else {
            workspacePath
        }
        return "Call $title at $disambiguator"
    }
}

internal data class DriveOption(val destination: DriveDestination, val blocker: String? = null)

internal fun CallDirectory.driveSessions(): List<DriveOption> = callableSessions.filterNot { it.archived }.map {
    DriveOption(it.driveDestination(), it.driveBlocker())
}

internal fun CallDirectory.driveWorkspaces(): List<DriveOption> {
    if (!canStartNewCall || !workspacesLoaded || workspaceLoadFailed) return emptyList()
    val workspaces = workspacesInCallOrder().filterNot { it.workspacePath == managerRoot }.map {
        DriveOption(newDestination(it.workspacePath, it.displayName))
    }
    return managerRoot?.let { workspaces + DriveOption(newDestination(it, "Manager")) } ?: workspaces
}

/** Revalidate the exact destination shown to the user, not the selected session on the server. */
internal fun CallDirectory.driveBlocker(destination: DriveDestination): String? {
    if (voiceSupported != true || (!profileLoaded && destination.target != SessionTarget.VoiceInterpreter)) {
        return "The call directory isn't ready."
    }
    return when (val target = destination.target) {
        SessionTarget.VoiceInterpreter -> null
        is SessionTarget.ExistingSession -> {
            val session = callableSessions.firstOrNull { it.sessionId == target.sessionId && !it.archived }
            when {
                session == null -> "This session is no longer available."
                session.driveDestination() != destination -> "This session changed. Choose it again."
                else -> session.driveBlocker()
            }
        }
        is SessionTarget.NewSessionInWorkspace -> when {
            !canStartNewCall -> "New sessions do not support voice calls."
            workspaceLoadFailed -> "Couldn’t load workspaces."
            !workspacesLoaded -> "Loading workspaces…"
            else -> {
                val path = target.workspacePath
                val title = if (path == managerRoot) "Manager" else workspaces.firstOrNull { it.workspacePath == path }?.displayName
                when {
                    title == null -> "This workspace is no longer available."
                    newDestination(path, title) != destination -> "This workspace changed. Choose it again."
                    else -> null
                }
            }
        }
    }
}

private fun SessionMeta.driveDestination() = DriveDestination(
    SessionTarget.ExistingSession(sessionId),
    name?.trim()?.takeIf(String::isNotEmpty) ?: "$workspaceName · Session ${sessionId.substringAfter('~').take(8)}",
    workspacePath,
)

private fun SessionMeta.driveBlocker() = when {
    loading -> "Checking this session…"
    detailsUnavailable -> "Couldn’t verify this session."
    liveStatus == "working" -> "This session is working. Wait for it to finish or choose another destination."
    else -> null
}

private fun newDestination(path: String, title: String) = DriveDestination(
    SessionTarget.NewSessionInWorkspace(path), title, path,
)
