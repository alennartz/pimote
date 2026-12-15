package com.pimote.wear

import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ResumeTest {
    private val key = Decision("session", "revision", "ask")
    private val original = Item(key, "project", "Decision", false, "Which option?")
    private val visible = Page.Queue(Summary(1, 0, "project"), original, 0)
    private val sent = mutableListOf<Pair<Decision, Action>>()
    private val controller = object : QueueController {
        override val state = MutableStateFlow(WatchState(visible))
        override fun revisit() = Unit
        override fun act(key: Decision, action: Action) { sent += key to action }
    }

    @Test fun `return from native dictation preserves the screen and sends exactly once after revalidation`() {
        val watch = ForegroundQueue()
        watch.show(controller, WatchState(visible))
        watch.disconnect()
        watch.act(key, Action.Reply("East"))
        watch.show(controller, WatchState(Page.Loading("Checking queue")))
        assertEquals(visible, watch.state.value.page)
        assertTrue(sent.isEmpty())
        watch.show(controller, WatchState(visible))
        watch.show(controller, WatchState(visible))
        assertEquals(listOf(key to Action.Reply("East")), sent)
    }

    @Test fun `a different question cannot receive the native input result`() {
        val watch = ForegroundQueue()
        watch.show(controller, WatchState(visible))
        watch.disconnect()
        watch.act(key, Action.Reply("East"))
        controller.state.value = WatchState(visible.copy(item = original.copy(key = key.copy(requestId = "new"))))
        watch.show(controller, controller.state.value)
        assertNotNull(watch.state.value.notice)
        watch.show(controller, WatchState(visible))
        assertTrue(sent.isEmpty())
    }
}
