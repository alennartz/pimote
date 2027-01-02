package com.pimote.wear

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class Row(
    val id: String,
    val revision: String,
    val workspace: String,
    val done: Boolean,
    val taskToken: String? = null,
    val path: String = workspace,
    val durable: Boolean = false,
)

fun List<Row>.summary() = Summary(count { !it.done }, count { it.done }, firstOrNull()?.workspace)

interface QueueSource {
    val changes: Flow<*>
    suspend fun rotation(): List<Row>
    suspend fun open(row: Row, alert: ConversationAlert? = null): Item
    suspend fun submit(item: Item, action: Action)
    suspend fun read(item: Item, previous: Boolean): String
    suspend fun release() {}
    fun takeArchiveFailure(): Boolean = false
}

interface QueueController {
    val state: StateFlow<WatchState>
    fun act(key: Decision, action: Action)
}

fun startQueue(
    scope: CoroutineScope,
    source: QueueSource,
    selected: Decision? = null,
    alert: ConversationAlert? = null,
): QueueController = Rotation(scope, source, selected, alert)

private class Rotation(
    private val scope: CoroutineScope,
    private val source: QueueSource,
    private var selected: Decision?,
    private var alert: ConversationAlert?,
) : QueueController {
    override val state = MutableStateFlow(WatchState(Page.Loading("Checking queue")))
    private val lock = Mutex()
    private val item get() = (state.value.page as? Page.Queue)?.item

    init {
        scope.launch {
            source.changes.map { Unit }.conflate().onStart { emit(Unit) }.collect {
                lock.withLock { refresh(state.value.notice) }
            }
        }
    }

    private suspend fun refresh(notice: String? = null, advance: Boolean = false) {
        if (state.value.page is Page.Unavailable) return
        val rows = source.rotation()
        val failed = source.takeArchiveFailure()
        val index = rows.indexOfFirst { it.id == selected?.conversationId && it.revision == selected?.revision }
        val requested = alert
        val next = if (requested != null) {
            rows.singleOrNull { it.id == requested.conversationId } ?: return unavailable()
        } else rows.getOrNull(if (advance) index + 1 else index) ?: rows.firstOrNull()
        val loaded = next?.let { row ->
            try {
                source.open(row, requested)
            } catch (_: StaleDecision) {
                return unavailable()
            } catch (_: CommandRejected) {
                if (requested != null) return unavailable("Can’t open this conversation")
                Item(Decision(row.id, row.revision), row.workspace, null, row.done,
                    "Couldn’t open this conversation. Check your phone.", canReply = false, canPark = false)
            }
        }
        if (requested != null && loaded != null && !loaded.canReply && loaded.options.isEmpty()) {
            return unavailable("Not supported on watch")
        }
        if (next == null) source.release()
        val existing = item
        val shown = if (loaded != null && existing != null && existing.key == loaded.key &&
            (loaded.completionId == null || loaded.completionId == existing.completionId)) {
            loaded.copy(previous = existing.previous,
                text = if (loaded.deferred && !existing.deferred) existing.text else loaded.text,
                deferred = loaded.deferred && existing.deferred)
        } else loaded
        selected = shown?.key
        state.value = WatchState(Page.Queue(rows.summary(), shown),
            notice = if (failed) "Archive failed. Check Pimote on your phone." else notice)
    }

    private fun unavailable(reason: String = "Alert no longer available") {
        state.value = WatchState(Page.Unavailable(reason))
    }

    override fun act(key: Decision, action: Action) {
        val snapshot = state.value
        val target = item ?: return
        if (target.key != key || snapshot.busy || !target.allows(action)) return
        if (!state.compareAndSet(snapshot, snapshot.copy(busy = true, notice = null))) return
        scope.launch {
            lock.withLock {
                if (item?.key != key) return@withLock
                try {
                    when (action) {
                        Action.Expand, Action.Previous -> {
                            val previous = action == Action.Previous
                            val text = source.read(target, previous)
                            val updated = if (previous) target.copy(previous = text) else target.copy(text = text, deferred = false)
                            state.value = WatchState((state.value.page as Page.Queue).copy(item = updated))
                        }
                        else -> {
                            if (action != Action.Next) source.submit(target, action)
                            alert = null
                            refresh(advance = action !is Action.MarkRead)
                        }
                    }
                } catch (_: StaleDecision) {
                    refresh("This conversation changed. Check again.")
                } catch (_: CommandRejected) {
                    refresh("Not accepted. Check Pimote on your phone.")
                }
            }
        }
    }
}

private fun Item.allows(action: Action) = when (action) {
    is Action.MarkRead -> readableId == action.notificationId
    Action.Archive -> canArchive
    Action.Park -> canPark
    Action.Expand -> deferred
    Action.Previous, Action.Next -> true
    is Action.Choose -> action.index in options.indices && key.requestId != null
    is Action.Reply -> canReply && action.text.isNotBlank()
}
