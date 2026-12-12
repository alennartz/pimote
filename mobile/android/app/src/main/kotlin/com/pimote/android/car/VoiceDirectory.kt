package com.pimote.android.car

import com.pimote.android.session.CallDirectory
import com.pimote.android.session.SessionMeta
import com.pimote.android.session.formatRelativeTime
import com.pimote.android.session.formatRelativeTimeMillis
import com.pimote.android.session.projectsInCallOrder
import com.pimote.android.session.sessionsInCallOrder
import com.pimote.android.telephony.PhoneAccountRules

internal enum class Destination { CURRENT, SESSION, MANAGER, FOLDER }

internal data class CarTarget(
    val uri: String,
    val title: String,
    val detail: String,
    val destination: Destination,
    val busy: Boolean = false,
    val loading: Boolean = false,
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
    private val manager = book.managerRoot?.takeIf { book.foldersLoaded }?.let { root ->
        val existing = sessions.firstOrNull { it.folderPath == root }
        byId[existing?.sessionId] ?: Entry(CarTarget(
            projectUri(root), "Call Manager", "Ask about folders and sessions", Destination.MANAGER,
        ), "manager")
    }
    private val projects by lazy { folderEntries() }
    private val home by lazy {
        val quick = listOfNotNull(current, last, manager)
        if (sessions.isEmpty()) quick + projects else (quick + byId.values).distinct()
    }

    fun find(uri: String): CarTarget? = when {
        manager?.target?.uri == uri -> manager.target
        else -> when (val parsed = PhoneAccountRules.parseDialUri(uri)) {
            is PhoneAccountRules.ParsedDial.Session -> byId[parsed.sessionId]?.target
            is PhoneAccountRules.ParsedDial.Project -> projects.firstOrNull { it.target.uri == uri }?.target
            null -> null
        }
    }

    /** Count exact matches across the entire directory before applying the host's row limit. */
    fun choices(text: String, folders: Boolean, limit: Int): CarChoices {
        val query = text.spoken()
        val empty = when {
            query == "redial" -> "No previous call in your open sessions"
            query.isNotEmpty() -> "No match. Try “resume” or “new in” and a folder name."
            folders -> "No folders available"
            else -> "No open sessions. Choose New session to get started."
        }
        fun show(entries: Collection<Entry>, direct: Entry? = null) =
            CarChoices(entries.take(limit.coerceAtLeast(0)).map { it.target }, direct?.target, empty)

        when (query) {
            "redial" -> return show(listOfNotNull(last), last)
            "resume", "continue", "resume current" -> return if (current != null) show(listOf(current), current) else show(byId.values)
            "call manager" -> return show(listOfNotNull(manager), manager)
            "" -> return show(if (folders) projects else home)
        }
        val create = start.find(query)
        val join = resume.find(query)
        val verb = create ?: join
        val needle = query.removePrefix(verb?.value.orEmpty())
        val candidates = when {
            create != null -> projects
            join != null -> byId.values
            folders -> projects
            sessions.isEmpty() -> home
            else -> home + projects
        }
        if (needle.isBlank()) return show(candidates)
        val exact = candidates.filter { needle in it.aliases }
        val partial = candidates.filter { entry -> needle !in entry.aliases && entry.aliases.any { needle in it } }
        return show(exact + partial, if (verb != null) exact.singleOrNull() else null)
    }

    private fun sessionEntries(): Map<String, Entry> {
        val labels = PhoneAccountRules.disambiguateFolderLabels(sessions.map { it.folderPath })
        val byPath = book.projects.associateBy { it.folderPath }
        return sessions.associate { session ->
            val folder = if (session.folderPath == book.managerRoot) "Manager" else byPath[session.folderPath]?.personaName
                ?: labels[session.folderPath] ?: session.folderName
            session.sessionId to sessionEntry(session, folder)
        }
    }

    private fun sessionEntry(session: SessionMeta, folder: String): Entry {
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
            folder.takeIf { name != null && it != name },
            session.modified.takeIf { it.isNotBlank() }?.let { formatRelativeTime(it, now) },
        ).joinToString(" · ")
        val title = name ?: folder
        val target = CarTarget(
            "pimote:${PhoneAccountRules.sessionHandleId(session.sessionId)}", title, detail,
            if (selected) Destination.CURRENT else Destination.SESSION, busy, session.loading,
        )
        return Entry(target, title, folder, session.folderName, "$folder $title")
    }

    private fun folderEntries(): List<Entry> {
        if (!book.foldersLoaded) return emptyList()
        val labels = PhoneAccountRules.disambiguateFolderLabels(book.projects.map { it.folderPath })
        return book.projectsInCallOrder().map { project ->
            val title = project.personaName ?: labels[project.folderPath] ?: project.folderName
            val parent = PhoneAccountRules.rootSegmentOf(project.folderPath)
            val detail = listOfNotNull(
                "New session", if (project.favorite) "Favorite" else null,
                project.lastActivityMs?.let { formatRelativeTimeMillis(it, now) },
            ).joinToString(" · ")
            Entry(CarTarget(projectUri(project.folderPath), title, detail, Destination.FOLDER),
                title, project.folderName, "${parent.orEmpty()} ${project.folderName}")
        }
    }

    private fun projectUri(path: String) = "pimote:${PhoneAccountRules.projectHandleId(path)}"
}
