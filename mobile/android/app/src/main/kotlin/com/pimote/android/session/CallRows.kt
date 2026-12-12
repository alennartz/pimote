package com.pimote.android.session

import com.pimote.android.telephony.PhoneAccountRules

internal data class CallRow(val title: String, val subtitle: String, val dialUri: String)

internal fun CallDirectory.sessionsInCallOrder(): List<SessionMeta> =
    openSessions.sortedBy { it.sessionId != selectedSessionId }

internal fun CallDirectory.openSessionRows(now: Long, limit: Int = Int.MAX_VALUE): List<CallRow> {
    val labels = PhoneAccountRules.disambiguateFolderLabels(openSessions.map { it.folderPath })
    val personaPaths = projects.filter { it.personaName != null }.map { it.folderPath }.toSet()
    return sessionsInCallOrder().take(limit).map { session ->
        val folderLabel = if (session.folderPath == managerRoot || session.folderPath in personaPaths) {
            session.folderName
        } else {
            labels[session.folderPath] ?: session.folderName
        }
        val status = when {
            session.sessionId == selectedSessionId -> "Current"
            session.liveStatus == "working" -> "Working"
            else -> null
        }
        val modified = session.modified.takeIf(String::isNotBlank)?.let { formatRelativeTime(it, now) }
        CallRow(
            title = sessionDisplayName(session),
            subtitle = listOfNotNull(status, folderLabel, modified).joinToString(" · "),
            dialUri = "pimote:${PhoneAccountRules.sessionHandleId(session.sessionId)}",
        )
    }
}

internal fun CallDirectory.projectsInCallOrder(): List<ProjectMeta> =
    projects.sortedWith(
        compareByDescending<ProjectMeta> { it.favorite }
            .thenByDescending { it.activeSessionCount > 0 }
            .thenByDescending { it.lastActivityMs ?: 0L }
            .thenBy { it.displayName.lowercase() }
            .thenBy { it.folderPath },
    )

internal fun CallDirectory.newCallRows(now: Long, limit: Int = Int.MAX_VALUE): List<CallRow> {
    val labels = PhoneAccountRules.disambiguateFolderLabels(projects.map { it.folderPath })
    return projectsInCallOrder().take(limit).map { folder ->
        val activity = folder.lastActivityMs?.let { formatRelativeTimeMillis(it, now) }
        CallRow(
            title = folder.personaName ?: labels[folder.folderPath] ?: folder.folderName,
            subtitle = activity?.let { "New session · $it" } ?: "New session",
            dialUri = "pimote:${PhoneAccountRules.projectHandleId(folder.folderPath)}",
        )
    }
}
