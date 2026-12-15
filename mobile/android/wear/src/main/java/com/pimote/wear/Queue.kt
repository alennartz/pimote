package com.pimote.wear

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class Row(val id: String, val revision: String, val workspace: String, val done: Boolean, val taskToken: String? = null, val path: String = workspace)

fun List<Row>.summary() = Summary(count { !it.done }, count { it.done }, firstOrNull()?.workspace)

interface QueueSource {
    val changes: Flow<*>
    suspend fun rotation(): List<Row>
    suspend fun open(row: Row): Item
    suspend fun submit(item: Item, action: Action)
    suspend fun read(item: Item, previous: Boolean): String
    suspend fun release() {}
    fun takeArchiveFailure(): Boolean = false
}

interface QueueController {
    val state: StateFlow<WatchState>
    fun act(key: Decision, action: Action)
}

fun startQueue(scope: CoroutineScope, source: QueueSource, selected: Decision? = null): QueueController =
    Rotation(scope, source, selected)

private class Rotation(
    private val scope: CoroutineScope,
    private val source: QueueSource,
    private var selected: Decision?,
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
        val rows = source.rotation()
        val failed = source.takeArchiveFailure()
        val index = rows.indexOfFirst { it.id == selected?.sessionId && it.revision == selected?.revision }
        val next = rows.getOrNull(if (advance) index + 1 else index) ?: rows.firstOrNull()
        val loaded = next?.let { row ->
            try {
                source.open(row)
            } catch (_: CommandRejected) {
                Item(Decision(row.id, row.revision), row.workspace, null, row.done,
                    "Couldn’t open this session. Check your phone.", canReply = false, canPark = false)
            }
        }
        if (next == null) source.release()
        val existing = item
        val shown = if (loaded != null && existing != null && existing.key == loaded.key) {
            loaded.copy(previous = existing.previous,
                text = if (loaded.deferred && !existing.deferred) existing.text else loaded.text,
                deferred = loaded.deferred && existing.deferred)
        } else loaded
        selected = shown?.key
        state.value = WatchState(Page.Queue(rows.summary(), shown),
            notice = if (failed) "Archive failed. Check Pimote on your phone." else notice)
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
                            refresh(advance = true)
                        }
                    }
                } catch (_: StaleDecision) {
                    refresh("This session changed. Check again.")
                } catch (_: CommandRejected) {
                    refresh("Not accepted. Check Pimote on your phone.")
                }
            }
        }
    }
}

private fun Item.allows(action: Action) = when (action) {
    Action.Archive -> canArchive && done
    Action.Park -> canPark
    Action.Expand -> deferred
    Action.Previous, Action.Next -> true
    is Action.Choose -> action.index in options.indices && key.requestId != null
    is Action.Reply -> canReply && action.text.isNotBlank()
}
