package com.pimote.wear

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class WatchTest {
    private val first = Decision("one", "a", "ask")
    private val last = Decision("two", "b")
    private val question = Item(first, "work", "Coffee", false, "Which?", listOf("Tea", "Coffee"))
    private val done = Item(last, "work", "Payment", true, "Ready", canArchive = true)

    @Test fun `skip is local and only lasts for this revision, cleared decisions advance`() = runTest {
        val remote = FakeQueue(question, done)
        val watch = startQueue(backgroundScope, remote)
        runCurrent()
        assertEquals(question, watch.queue().item)
        watch.act(first, Action.Skip)
        runCurrent()
        assertEquals(done, watch.queue().item)
        watch.act(last, Action.Archive)
        runCurrent()
        assertNull(watch.queue().item)
        assertEquals(1, watch.queue().skipped)
        val updated = question.copy(key = first.copy(revision = "new"))
        remote.items.value = listOf(updated)
        runCurrent()
        assertEquals(updated, watch.queue().item)
        assertEquals(listOf(last to Action.Archive), remote.sent)
    }

    @Test fun `a late dictation cannot answer a replacement question, and double taps submit once`() = runTest {
        val remote = FakeQueue(question, done)
        val watch = startQueue(backgroundScope, remote)
        runCurrent()
        val replacement = first.copy(requestId = "different", revision = "changed")
        remote.items.value = listOf(question.copy(key = replacement), done)
        runCurrent()
        watch.act(first, Action.Reply("late"))
        watch.act(replacement, Action.Choose(1))
        watch.act(replacement, Action.Choose(1))
        runCurrent()
        assertEquals(listOf(replacement to Action.Choose(1)), remote.sent)
        assertEquals(done, watch.queue().item)
    }

    @Test fun `waiting for shared votes does not turn my answer into a skip`() = runTest {
        val remote = FakeQueue(question).apply { waitForOthers = true }
        val watch = startQueue(backgroundScope, remote)
        runCurrent()
        watch.act(first, Action.Choose(1))
        runCurrent()
        assertEquals(0, watch.queue().skipped)
        assertNull(watch.queue().item)
        assertEquals(1, watch.queue().answered)
    }

    @Test fun `a session that cannot be opened can still be skipped`() = runTest {
        val remote = FakeQueue(question, done).apply { inaccessible = first.sessionId }
        val watch = startQueue(backgroundScope, remote)
        runCurrent()
        val unavailable = requireNotNull(watch.queue().item)
        assertFalse(unavailable.canReply)
        watch.act(unavailable.key, Action.Skip)
        runCurrent()
        assertEquals(done, watch.queue().item)
    }

    private fun QueueController.queue() = state.value.page as Page.Queue

    private class FakeQueue(vararg initial: Item) : QueueSource {
        var waitForOthers = false
        var inaccessible: String? = null
        val items = MutableStateFlow(initial.toList())
        override val changes = items
        val sent = mutableListOf<Pair<Decision, Action>>()
        override suspend fun rotation() = items.value.map { Row(it.key.sessionId, it.key.revision, it.workspace, it.done) }
        override suspend fun open(row: Row): Item {
            if (row.id == inaccessible) throw CommandRejected()
            return items.value.first { it.key.sessionId == row.id }
        }
        override suspend fun submit(item: Item, action: Action) {
            sent += item.key to action
            if (!waitForOthers) items.value = items.value - item
        }
        override suspend fun read(item: Item, previous: Boolean) = error("not expected")
    }
}
