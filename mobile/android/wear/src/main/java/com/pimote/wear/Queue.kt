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
    fun revisit()
    fun act(key: Decision, action: Action)
}

class Pass {
    internal val skipped = mutableMapOf<String, String>()
    internal val answered = mutableMapOf<String, String>()
    internal var current: Decision? = null
}

fun startQueue(scope: CoroutineScope, source: QueueSource, pass: Pass = Pass()): QueueController =
    Rotation(scope, source, pass)

private class Rotation(
    private val scope: CoroutineScope,
    private val source: QueueSource,
    private val pass: Pass,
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

    private suspend fun refresh(notice: String? = null) {
        val rows = source.rotation()
        val failed = source.takeArchiveFailure()
        val revisions = rows.associate { it.id to it.revision }
        pass.skipped.entries.removeAll { revisions[it.key] != it.value }
        pass.answered.entries.removeAll { revisions[it.key] != it.value }
        val remaining = rows.filterNot { it.id in pass.skipped || it.id in pass.answered }
        val next = remaining.find { it.id == pass.current?.sessionId && it.revision == pass.current?.revision }
            ?: remaining.firstOrNull()
        val selected = next?.let { row ->
            try {
                source.open(row)
            } catch (_: CommandRejected) {
                Item(Decision(row.id, row.revision), row.workspace, null, row.done,
                    "Couldn’t open this session. Skip it or check your phone.", canReply = false)
            }
        }
        if (next == null) source.release()
        val existing = item
        val shown = if (selected != null && existing != null && existing.key == selected.key) {
            selected.copy(previous = existing.previous,
                text = if (selected.deferred && !existing.deferred) existing.text else selected.text,
                deferred = selected.deferred && existing.deferred)
        } else selected
        pass.current = shown?.key
        state.value = WatchState(Page.Queue(rows.summary(), shown, pass.skipped.size, pass.answered.size),
            notice = if (failed) "Archive failed. Check Pimote on your phone." else notice)
    }

    override fun revisit() {
        scope.launch { lock.withLock {
            pass.skipped.clear()
            pass.current = null
            refresh()
        } }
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
                            if (action != Action.Skip) source.submit(target, action)
                            if (action == Action.Skip) pass.skipped[key.sessionId] = key.revision
                            else if (action != Action.Archive) pass.answered[key.sessionId] = key.revision
                            pass.current = null
                            refresh()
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
    Action.Expand -> deferred
    Action.Previous, Action.Skip -> true
    is Action.Choose -> action.index in options.indices && key.requestId != null
    is Action.Reply -> canReply && action.text.isNotBlank()
}
