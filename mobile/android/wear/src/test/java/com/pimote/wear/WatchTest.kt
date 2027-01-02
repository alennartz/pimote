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

    @Test fun `Next cycles through every item without mutating the rotation and Park removes it everywhere`() = runTest {
        val remote = FakeQueue(question, done)
        val watch = startQueue(backgroundScope, remote)
        runCurrent()
        assertEquals(question, watch.queue().item)
        watch.act(first, Action.Next)
        runCurrent()
        assertEquals(done, watch.queue().item)
        watch.act(last, Action.Next)
        runCurrent()
        assertEquals(question, watch.queue().item)
        assertTrue(remote.sent.isEmpty())
        watch.act(first, Action.Park)
        runCurrent()
        assertEquals(done, watch.queue().item)
        assertEquals(0, watch.queue().summary.blocked)
        watch.act(last, Action.Archive)
        runCurrent()
        assertNull(watch.queue().item)
        assertEquals(listOf(first to Action.Park, last to Action.Archive), remote.sent)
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

    @Test fun `a pending shared vote remains in rotation until the server resolves it`() = runTest {
        val remote = FakeQueue(question, done).apply { waitForOthers = true }
        val watch = startQueue(backgroundScope, remote)
        runCurrent()
        watch.act(first, Action.Choose(1))
        runCurrent()
        assertEquals(done, watch.queue().item)
        watch.act(last, Action.Next)
        runCurrent()
        assertEquals(question, watch.queue().item)
    }

    @Test fun `Next works even if the current conversation cannot be opened`() = runTest {
        val remote = FakeQueue(question, done).apply { inaccessible = first.conversationId }
        val watch = startQueue(backgroundScope, remote)
        runCurrent()
        val unavailable = requireNotNull(watch.queue().item)
        assertFalse(unavailable.canReply)
        watch.act(unavailable.key, Action.Next)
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
        override suspend fun rotation() = items.value.map { Row(it.key.conversationId, it.key.revision, it.workspace, it.done) }
        override suspend fun open(row: Row, alert: ConversationAlert?): Item {
            if (row.id == inaccessible) throw CommandRejected()
            return items.value.first { it.key.conversationId == row.id }
        }
        override suspend fun submit(item: Item, action: Action) {
            sent += item.key to action
            if (!waitForOthers) items.value = items.value - item
        }
        override suspend fun read(item: Item, previous: Boolean) = error("not expected")
    }
}
