package com.pimote.android.conversation

import com.pimote.android.net.WsClient
import com.pimote.android.net.WsState
import com.pimote.android.protocol.GetRotationCommand
import com.pimote.android.protocol.RotationChangedEvent
import com.pimote.android.protocol.RotationRow
import com.pimote.android.protocol.RotationSnapshot
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.transformLatest

internal data class CallRotation(val snapshot: RotationSnapshot? = null, val failed: Boolean = false)

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
internal fun WsClient.callRotation(): Flow<CallRotation> = state.transformLatest { socket ->
    emit(CallRotation())
    if (socket != WsState.Connected) return@transformLatest
    events.filterIsInstance<RotationChangedEvent>().map { Unit }.onStart { emit(Unit) }
        .conflate().collect {
            val snapshot = try {
                request(GetRotationCommand(UUID.randomUUID().toString()), RotationSnapshot.serializer()).data
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            emit(CallRotation(snapshot, failed = snapshot == null))
        }
}

internal data class QueuedConversation(val conversationId: String, val phase: String)

internal fun CallDirectory.emptyCallQueueMessage(): String {
    val calls = callableConversations
    return when {
        !canStartNewCall && calls.isEmpty() -> "No open conversations support voice calls."
        calls.size < openConversations.size -> "No voice conversations need attention."
        else -> "You’re caught up. No conversations need attention."
    }
}

internal fun CallDirectory.callQueue(rows: List<RotationRow>): List<QueuedConversation> {
    val open = callableConversations.associateBy { it.conversationId }
    return rows.mapNotNull { row ->
        if (row.archived || row.park != null) return@mapNotNull null
        val phase = when (row.phase) {
            "blocked" -> "Blocked"
            "done" -> "Done"
            "new" -> "New"
            else -> return@mapNotNull null
        }
        val conversation = open[row.conversationId] ?: return@mapNotNull null
        if (conversation.workspacePath != row.workspacePath || conversation.archived || conversation.liveStatus == "working") return@mapNotNull null
        QueuedConversation(row.conversationId, phase)
    }
}
