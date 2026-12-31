package com.pimote.android.shortcuts

import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.ConversationRepository
import com.pimote.android.conversation.buildConversationWorkspaceGroups
import com.pimote.android.settings.Settings
import com.pimote.android.util.L
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/** Publish only from an in-use directory for the phone’s current account. */
internal class ShortcutsRunner(
    private val manager: ShortcutManagerFacade,
    private val settings: Settings,
    private val signedIn: StateFlow<Map<String, Boolean>>,
) {
    private val selected = combine(settings.current, signedIn) { config, grants ->
        config?.takeUnless { it.oauth && grants[it.id] == false }
    }

    suspend fun pruneStale() {
        settings.loaded.first { it }
        if (settings.loadFailed.value) return
        selected.map { it?.id }.distinctUntilChanged().collect { id ->
            synchronized(this) {
                runCatching {
                    if (manager.getDynamicShortcuts().any { id == null || it.serverId != id }) {
                        manager.setDynamicShortcuts(emptyList())
                    }
                }.onFailure { L.w("Shortcuts", "Could not clear obsolete shortcuts", it) }
            }
        }
    }

    @OptIn(FlowPreview::class)
    suspend fun follow(config: Settings.Config, repository: ConversationRepository) {
        combine(selected, repository.directory) { current, book ->
            book.takeIf { current == config && it.workspacesLoaded && it.profileLoaded }
        }.debounce(500).collect { book ->
            if (book != null) runCatching { publish(config, book) }
                .onFailure { L.w("Shortcuts", "Could not refresh shortcuts", it) }
        }
    }

    @Synchronized
    private fun publish(config: Settings.Config, book: CallDirectory) {
        if (settings.current.value != config || !config.hasRequiredGrant(signedIn.value)) return
        val conversations = book.callableConversations
        val workspaces = book.newCallWorkspaces
        val desired = if (workspaces.isNotEmpty() || conversations.isNotEmpty()) {
            val groups = buildConversationWorkspaceGroups(workspaces, conversations)
            ShortcutsSync.computeDesiredShortcuts(groups, manager.getMaxShortcutCountPerActivity(), config.id)
        } else emptyList()
        if (desired != manager.getDynamicShortcuts()) manager.setDynamicShortcuts(desired)
    }
}
