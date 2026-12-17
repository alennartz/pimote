package com.pimote.wear

import kotlinx.coroutines.flow.StateFlow

data class Summary(val waiting: Int, val done: Int, val next: String?)

data class Decision(val sessionId: String, val revision: String, val requestId: String? = null, val connectionId: String? = null)

data class SessionDetails(
    val primary: String? = null,
    val gitBranch: String? = null,
    val gitScope: String? = null,
    val costUsd: Double? = null,
    val costBands: List<Double> = listOf(1.0, 3.0, 10.0, 30.0),
    val contextPercent: Double? = null,
    val contextWindow: Int? = null,
)

data class Item(
    val key: Decision,
    val workspace: String,
    val title: String?,
    val done: Boolean,
    val text: String,
    val options: List<String> = emptyList(),
    val canReply: Boolean = true,
    val canArchive: Boolean = false,
    val canPark: Boolean = true,
    val deferred: Boolean = false,
    val previous: String? = null,
    val details: SessionDetails = SessionDetails(),
    val visuals: Map<String, String> = emptyMap(),
    val alert: SessionAlert? = null,
    val completionId: Long? = null,
    val latestReply: Boolean = false,
) {
    val readableId get() = completionId?.takeIf { latestReply && !deferred && text.isNotBlank() }
}

sealed interface Page {
    data class Setup(val instruction: String) : Page
    data class Login(val host: String, val profile: String) : Page
    data class Loading(val label: String) : Page
    data class Queue(val summary: Summary, val item: Item?) : Page {
        val hasNext get() = summary.waiting + summary.done > 1
    }
    data class Unavailable(val reason: String) : Page
    data object Offline : Page
}

data class WatchState(
    val page: Page,
    val busy: Boolean = false,
    val notice: String? = null,
    val refreshing: Boolean = false,
    val offline: Boolean = false,
    val canSignOut: Boolean = false,
)

sealed interface Action {
    data class MarkRead(val notificationId: Long) : Action
    data class Choose(val index: Int) : Action
    data class Reply(val text: String) : Action
    data object Archive : Action
    data object Next : Action
    data object Park : Action
    data object Expand : Action
    data object Previous : Action
}

interface Watch {
    val state: StateFlow<WatchState>
    fun signIn()
    fun signOut()
    fun retry()
    fun act(key: Decision, action: Action)
}
