package com.pimote.android.car

import com.pimote.android.call.ConversationTarget
import com.pimote.android.protocol.RotationRow
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.callQueue
import com.pimote.android.conversation.ConversationMeta
import com.pimote.android.conversation.formatRelativeTime
import com.pimote.android.conversation.formatRelativeTimeMillis
import com.pimote.android.conversation.workspacesInCallOrder
import com.pimote.android.conversation.conversationsInCallOrder
import com.pimote.android.telephony.PhoneAccountRules

internal enum class Destination { WORK_QUEUE, CURRENT, CONVERSATION, MANAGER, WORKSPACE }

internal val workQueue = CarTarget(
    PhoneAccountRules.WORK_QUEUE_URI, ConversationTarget.WorkQueue.NAME, "Manage your work queue by voice", Destination.WORK_QUEUE,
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
private val start = Regex("^new(?: conversation)?(?: in)?(?: |$)")
private val resume = Regex("^(?:continue|resume|call)(?: |$)")

private class Entry(val target: CarTarget, vararg names: String) {
    val aliases = names.map { it.spoken() }.filter { it.isNotBlank() }.distinct()
}

/** A snapshot of speakable names. Never turn chat text or a conversation ID into a car contact. */
internal class VoiceDirectory(
    private val book: CallDirectory,
    private val redial: String? = null,
    private val now: Long = System.currentTimeMillis(),
) {
    private val conversations = book.conversationsInCallOrder()
    private val byId = conversationEntries()
    private val current = byId[book.selectedConversationId]
    private val last = byId[redial]
    private val manager = byId[conversations.firstOrNull { it.workspacePath == book.managerRoot }?.conversationId]
        ?: book.managerToOpen?.let { root ->
            Entry(CarTarget(workspaceUri(root), "Call Manager", "Ask about workspaces and conversations", Destination.MANAGER), "manager")
        }
    private val workspaceChoices by lazy { workspaceEntries() }
    private val searchEntries by lazy {
        val quick = listOfNotNull(current, last, manager)
        if (conversations.isEmpty()) quick + workspaceChoices else (quick + byId.values).distinct()
    }

    fun queue(rows: List<RotationRow>): List<CarTarget> =
        book.callQueue(rows).map { row ->
            val target = byId.getValue(row.conversationId).target
            target.copy(detail = "${row.phase} · ${target.detail}", queued = true)
        }

    fun find(uri: String): CarTarget? = when (val parsed = PhoneAccountRules.parseDialUri(uri)) {
        PhoneAccountRules.ParsedDial.WorkQueue -> workQueue
        is PhoneAccountRules.ParsedDial.Conversation -> byId[parsed.conversationId]?.target
        is PhoneAccountRules.ParsedDial.Workspace -> manager?.target?.takeIf { it.uri == uri }
            ?: workspaceChoices.firstOrNull { it.target.uri == uri }?.target
        null -> null
    }

    /** Count exact matches across the entire directory before applying the host's row limit. */
    fun choices(text: String, workspaces: Boolean, limit: Int): CarChoices {
        val query = text.spoken()
        val empty = when {
            query == "redial" -> "No previous call in your open conversations"
            !book.canStartNewCall && workspaces -> "New conversations do not support voice calls"
            !book.canStartNewCall && query.isNotEmpty() -> "No match. Try “resume” and a conversation name."
            !book.canStartNewCall -> "No open conversations support voice calls."
            query.isNotEmpty() -> "No match. Try “resume” or “new in” and a workspace name."
            workspaces -> "No workspaces available"
            else -> "No open conversations. Choose New conversation to get started."
        }
        fun show(entries: Collection<Entry>, direct: Entry? = null) =
            CarChoices(entries.take(limit.coerceAtLeast(0)).map { it.target }, direct?.target, empty)

        when (query) {
            "redial" -> return show(listOfNotNull(last), last)
            "resume", "continue", "resume current" -> return if (current != null) show(listOf(current), current) else show(byId.values)
            "call manager" -> return show(listOfNotNull(manager), manager)
            "call work queue", "work queue" -> {
                val entry = Entry(workQueue)
                return show(listOf(entry), entry.takeIf { query.startsWith("call ") })
            }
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
            conversations.isEmpty() -> searchEntries
            else -> searchEntries + workspaceChoices
        }
        if (needle.isBlank()) return show(candidates)
        val exact = candidates.filter { needle in it.aliases }
        val partial = candidates.filter { entry -> needle !in entry.aliases && entry.aliases.any { needle in it } }
        return show(exact + partial, if (verb != null) exact.singleOrNull() else null)
    }

    private fun conversationEntries(): Map<String, Entry> {
        val labels = PhoneAccountRules.disambiguateWorkspaceLabels(conversations.map { it.workspacePath })
        val byPath = book.workspaces.associateBy { it.workspacePath }
        return conversations.associate { conversation ->
            val workspace = if (conversation.workspacePath == book.managerRoot) "Manager" else byPath[conversation.workspacePath]?.agentName
                ?: labels[conversation.workspacePath] ?: conversation.workspaceName
            conversation.conversationId to conversationEntry(conversation, workspace)
        }
    }

    private fun conversationEntry(conversation: ConversationMeta, workspace: String): Entry {
        val name = conversation.name?.let(PhoneAccountRules::sanitize)
        val selected = conversation.conversationId == book.selectedConversationId
        val busy = conversation.liveStatus == "working"
        val detail = listOfNotNull(
            if (busy) "Working" else null,
            when {
                selected -> "Current"
                conversation.conversationId == redial -> "Last call"
                else -> "Resume"
            },
            workspace.takeIf { name != null && it != name },
            conversation.modified.takeIf { it.isNotBlank() }?.let { formatRelativeTime(it, now) },
        ).joinToString(" · ")
        val title = name ?: workspace
        val target = CarTarget(
            "pimote:${PhoneAccountRules.conversationHandleId(conversation.conversationId)}", title, detail,
            if (selected) Destination.CURRENT else Destination.CONVERSATION, busy, conversation.loading,
        )
        return Entry(target, title, workspace, conversation.workspaceName, "$workspace $title")
    }

    private fun workspaceEntries(): List<Entry> {
        if (!book.workspacesLoaded) return emptyList()
        val workspaces = book.workspacesInCallOrder()
        val labels = PhoneAccountRules.disambiguateWorkspaceLabels(workspaces.map { it.workspacePath })
        return workspaces.map { workspace ->
            val title = labels[workspace.workspacePath] ?: workspace.workspaceName
            val parent = PhoneAccountRules.rootSegmentOf(workspace.workspacePath)
            val detail = listOfNotNull(
                "New conversation", if (workspace.favorite) "Favorite" else null,
                workspace.lastActivityMs?.let { formatRelativeTimeMillis(it, now) },
            ).joinToString(" · ")
            Entry(CarTarget(workspaceUri(workspace.workspacePath), title, detail, Destination.WORKSPACE),
                title, workspace.workspaceName, "${parent.orEmpty()} ${workspace.workspaceName}")
        }
    }

    private fun workspaceUri(path: String) = "pimote:${PhoneAccountRules.workspaceHandleId(path)}"
}
