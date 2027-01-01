package com.pimote.android.shortcuts

import com.pimote.android.conversation.ConversationWorkspaceGroup
import com.pimote.android.telephony.PhoneAccountRules

/**
 * A dynamic shortcut with an App Actions capability binding.
 */
data class DesiredShortcut(
    /** "project:<base64>" or [ShortcutsSync.FALLBACK_SHORTCUT_ID]. */
    val shortcutId: String,
    /** e.g. "repos pimote", or a user-visible label for the fallback. */
    val shortLabel: String,
    /** e.g. "Call repos pimote". */
    val longLabel: String,
    /** Value bound to `call.participant.name`; [ShortcutsSync.FALLBACK_PARAMETER] for the fallback. */
    val capabilityParameter: String,
    /** Utterance variants for the parameter binding. */
    val synonyms: List<String>,
    /** `pimote:project:<base64>` for workspace shortcuts; null for fallback (resolved at fulfillment time). */
    val pimoteUri: String?,
    /** 0 = highest. Drives `ShortcutInfoCompat.setRank()`. */
    val rank: Int,
    val serverId: String? = null,
)

object ShortcutsSync {

    /** Fixed sentinel id for the generic fallback shortcut. */
    const val FALLBACK_SHORTCUT_ID: String = "fallback"

    /** Fixed sentinel parameter value for the generic fallback shortcut. */
    const val FALLBACK_PARAMETER: String = "fallback"

    /**
     * Synonyms for the generic fallback shortcut, including pronunciation
     * variants. Order is significant only for stability of the assertion.
     */
    val FALLBACK_SYNONYMS: List<String> = listOf(
        "Pimote",
        "pee mote",
        "pee-mote",
        "pie mote",
        "pie-mote",
        "my pi",
    )

    data class SyncOps(
        val toDelete: List<String>,
        val toUpsert: List<DesiredShortcut>,
    )

    /**
     * Build the desired shortcut list from sorted workspace groups (most-recent
     * first) and the runtime cap. Returns at most [maxShortcuts] entries:
     *  - rank 0: the generic fallback shortcut (always present)
     *  - rank 1..N-1: top (maxShortcuts - 1) workspaces by recency
     */
    fun computeDesiredShortcuts(
        groups: List<ConversationWorkspaceGroup>,
        maxShortcuts: Int,
        serverId: String? = null,
    ): List<DesiredShortcut> {
        fun scoped(id: String) = if (serverId == null) id else "$serverId:$id"
        val cap = maxShortcuts.coerceAtLeast(1)
        val fallback = DesiredShortcut(
            shortcutId = scoped(FALLBACK_SHORTCUT_ID),
            serverId = serverId,
            shortLabel = "Pimote",
            longLabel = "Call Pimote",
            capabilityParameter = FALLBACK_PARAMETER,
            synonyms = FALLBACK_SYNONYMS,
            pimoteUri = null,
            rank = 0,
        )
        if (cap <= 1) return listOf(fallback)
        val workspaceShortcuts = groups.take(cap - 1).mapIndexed { index, g ->
            val root = PhoneAccountRules.rootSegmentOf(g.workspace.workspacePath)
            val shortLabel = if (root != null) "$root ${g.workspace.workspaceName}" else g.workspace.workspaceName
            val handleId = PhoneAccountRules.workspaceHandleId(g.workspace.workspacePath)
            DesiredShortcut(
                shortcutId = scoped(handleId),
                serverId = serverId,
                shortLabel = shortLabel,
                longLabel = "Call $shortLabel",
                capabilityParameter = shortLabel,
                synonyms = synonymsFor(root, g.workspace.workspaceName),
                pimoteUri = "pimote:$handleId",
                rank = index + 1,
            )
        }
        return listOf(fallback) + workspaceShortcuts
    }

    /**
     * Diff two lists by [DesiredShortcut.shortcutId] + content equality.
     *
     * **Caller note:** [SyncOps.toUpsert] only contains entries whose content
     * changed (or are newly added) — it deliberately omits content-equal
     * entries. It is therefore *not* the right input for
     * [ShortcutManagerFacade.setDynamicShortcuts], which replaces the full
     * dynamic-shortcut set: passing only `toUpsert` would drop unchanged
     * shortcuts. To apply these ops via the facade, build the new full set as
     * `existing.filterNot { it.shortcutId in toDelete } + toUpsert` (replacing
     * any matching id from existing with its upserted version) and pass that
     * to `setDynamicShortcuts`. The current [ShortcutsRunner] sidesteps this
     * entirely by computing `desired` and calling `setDynamicShortcuts(desired)`
     * directly when `desired != existing`.
     */
    fun diff(
        desired: List<DesiredShortcut>,
        existing: List<DesiredShortcut>,
    ): SyncOps {
        val desiredById = desired.associateBy { it.shortcutId }
        val existingById = existing.associateBy { it.shortcutId }
        val toDelete = existing.filter { it.shortcutId !in desiredById }.map { it.shortcutId }
        val toUpsert = desired.filter { d ->
            val e = existingById[d.shortcutId]
            e == null || e != d
        }
        return SyncOps(toDelete = toDelete, toUpsert = toUpsert)
    }

    /**
     * Synonym set for a workspace shortcut. No pronunciation variants here \u2014
     * those only go on the fallback shortcut.
     */
    fun synonymsFor(rootSegment: String?, workspaceName: String): List<String> {
        if (rootSegment == null) return listOf(workspaceName)
        return listOf(workspaceName, "$rootSegment $workspaceName")
    }

}
