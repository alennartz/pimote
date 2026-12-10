package com.pimote.android.car

import com.pimote.android.call.SessionTarget
import com.pimote.android.protocol.RotationRow
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.callQueue
import com.pimote.android.session.SessionMeta
import com.pimote.android.session.formatRelativeTime
import com.pimote.android.session.formatRelativeTimeMillis
import com.pimote.android.session.workspacesInCallOrder
import com.pimote.android.session.sessionsInCallOrder
import com.pimote.android.telephony.PhoneAccountRules

internal enum class Destination { INTERPRETER, CURRENT, SESSION, MANAGER, WORKSPACE }

internal val interpreter = CarTarget(
    PhoneAccountRules.INTERPRETER_URI, SessionTarget.VoiceInterpreter.NAME, "Manage your work queue by voice", Destination.INTERPRETER,
)

internal data class CarTarget(
    val uri: String,
    val title: String,
    val detail: String,
    val destination: Destination,
    val busy: Boolean = false,
    val loading: Boolean = false,
    val queued: Boolean = false,
)

internal data class CarChoices(val rows: List<CarTarget>, val direct: CarTarget?, val empty: String)

private val separators = Regex("[^\\p{L}\\p{N}]+")
private fun String.spoken() = lowercase().replace(separators, " ").trim()
private val start = Regex("^new(?: session)?(?: in)?(?: |$)")
private val resume = Regex("^(?:continue|resume|call)(?: |$)")

private class Entry(val target: CarTarget, vararg names: String) {
    val aliases = names.map { it.spoken() }.filter { it.isNotBlank() }.distinct()
}

/** A snapshot of speakable names. Never turn chat text or a session ID into a car contact. */
internal class VoiceDirectory(
    private val book: CallDirectory,
    private val redial: String? = null,
    private val now: Long = System.currentTimeMillis(),
) {
    private val sessions = book.sessionsInCallOrder()
    private val byId = sessionEntries()
    private val current = byId[book.selectedSessionId]
    private val last = byId[redial]
    private val manager = book.managerRoot?.takeIf { book.workspacesLoaded }?.let { root ->
        val existing = sessions.firstOrNull { it.workspacePath == root }
        byId[existing?.sessionId] ?: if (!book.canStartNewCall) null else Entry(CarTarget(
            workspaceUri(root), "Call Manager", "Ask about workspaces and sessions", Destination.MANAGER,
        ), "manager")
    }
    private val workspaceChoices by lazy { workspaceEntries() }
    private val searchEntries by lazy {
        val quick = listOfNotNull(current, last, manager)
        if (sessions.isEmpty()) quick + workspaceChoices else (quick + byId.values).distinct()
    }

    fun queue(rows: List<RotationRow>): List<CarTarget> =
        book.callQueue(rows).map { row ->
            val target = byId.getValue(row.sessionId).target
            target.copy(detail = "${row.phase} · ${target.detail}", queued = true)
        }

    fun find(uri: String): CarTarget? = when {
        manager?.target?.uri == uri -> manager.target
        else -> when (val parsed = PhoneAccountRules.parseDialUri(uri)) {
            PhoneAccountRules.ParsedDial.VoiceInterpreter -> interpreter
            is PhoneAccountRules.ParsedDial.Session -> byId[parsed.sessionId]?.target
            is PhoneAccountRules.ParsedDial.Workspace -> workspaceChoices.firstOrNull { it.target.uri == uri }?.target
            null -> null
        }
    }

    /** Count exact matches across the entire directory before applying the host's row limit. */
    fun choices(text: String, workspaces: Boolean, limit: Int): CarChoices {
        val query = text.spoken()
        val empty = when {
            query == "redial" -> "No previous call in your open sessions"
            !book.canStartNewCall && workspaces -> "New sessions do not support voice calls"
            !book.canStartNewCall && query.isNotEmpty() -> "No match. Try “resume” and a session name."
            !book.canStartNewCall -> "No open sessions support voice calls."
            query.isNotEmpty() -> "No match. Try “resume” or “new in” and a workspace name."
            workspaces -> "No workspaces available"
            else -> "No open sessions. Choose New session to get started."
        }
        fun show(entries: Collection<Entry>, direct: Entry? = null) =
            CarChoices(entries.take(limit.coerceAtLeast(0)).map { it.target }, direct?.target, empty)

        when (query) {
            "redial" -> return show(listOfNotNull(last), last)
            "resume", "continue", "resume current" -> return if (current != null) show(listOf(current), current) else show(byId.values)
            "call voice interpreter", "voice interpreter" -> {
                val entry = Entry(interpreter)
                return show(listOf(entry), entry.takeIf { query.startsWith("call ") })
            }
            "call manager" -> return show(listOfNotNull(manager), manager)
            "" -> return show(if (workspaces) workspaceChoices else searchEntries)
        }
        val create = start.find(query)
        val join = resume.find(query)
        val verb = create ?: join
        val needle = query.removePrefix(verb?.value.orEmpty())
        val candidates = when {
            create != null -> workspaceChoices
            join != null -> byId.values
            workspaces -> workspaceChoices
            sessions.isEmpty() -> searchEntries
            else -> searchEntries + workspaceChoices
        }
        if (needle.isBlank()) return show(candidates)
        val exact = candidates.filter { needle in it.aliases }
        val partial = candidates.filter { entry -> needle !in entry.aliases && entry.aliases.any { needle in it } }
        return show(exact + partial, if (verb != null) exact.singleOrNull() else null)
    }

    private fun sessionEntries(): Map<String, Entry> {
        val labels = PhoneAccountRules.disambiguateWorkspaceLabels(sessions.map { it.workspacePath })
        val byPath = book.workspaces.associateBy { it.workspacePath }
        return sessions.associate { session ->
            val workspace = if (session.workspacePath == book.managerRoot) "Manager" else byPath[session.workspacePath]?.agentName
                ?: labels[session.workspacePath] ?: session.workspaceName
            session.sessionId to sessionEntry(session, workspace)
        }
    }

    private fun sessionEntry(session: SessionMeta, workspace: String): Entry {
        val name = session.name?.let(PhoneAccountRules::sanitize)
        val selected = session.sessionId == book.selectedSessionId
        val busy = session.liveStatus == "working"
        val detail = listOfNotNull(
            if (busy) "Working" else null,
            when {
                selected -> "Current"
                session.sessionId == redial -> "Last call"
                else -> "Resume"
            },
            workspace.takeIf { name != null && it != name },
            session.modified.takeIf { it.isNotBlank() }?.let { formatRelativeTime(it, now) },
        ).joinToString(" · ")
        val title = name ?: workspace
        val target = CarTarget(
            "pimote:${PhoneAccountRules.sessionHandleId(session.sessionId)}", title, detail,
            if (selected) Destination.CURRENT else Destination.SESSION, busy, session.loading,
        )
        return Entry(target, title, workspace, session.workspaceName, "$workspace $title")
    }

    private fun workspaceEntries(): List<Entry> {
        if (!book.workspacesLoaded) return emptyList()
        val labels = PhoneAccountRules.disambiguateWorkspaceLabels(book.workspaces.map { it.workspacePath })
        return book.workspacesInCallOrder().map { workspace ->
            val title = workspace.agentName ?: labels[workspace.workspacePath] ?: workspace.workspaceName
            val parent = PhoneAccountRules.rootSegmentOf(workspace.workspacePath)
            val detail = listOfNotNull(
                "New session", if (workspace.favorite) "Favorite" else null,
                workspace.lastActivityMs?.let { formatRelativeTimeMillis(it, now) },
            ).joinToString(" · ")
            Entry(CarTarget(workspaceUri(workspace.workspacePath), title, detail, Destination.WORKSPACE),
                title, workspace.workspaceName, "${parent.orEmpty()} ${workspace.workspaceName}")
        }
    }

    private fun workspaceUri(path: String) = "pimote:${PhoneAccountRules.workspaceHandleId(path)}"
}
