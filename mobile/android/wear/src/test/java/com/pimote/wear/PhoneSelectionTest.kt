package com.pimote.wear

import com.pimote.wear.auth.Credentials
import com.pimote.wear.tile.QueueComplication
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PhoneSelectionTest {
    private val origin = "https://example.org:8443"
    private val allowed = setOf("home")
    private val home = PhoneState.parse("home", origin, "alex", "oauth", allowed)
    private val work = PhoneState.parse("work", origin, "sam", "direct", allowed)

    @Test fun `direct connections preserve the port and never consult OAuth or forward phone credentials`() = runTest {
        val direct = checkNotNull(work.selection).credentials { error("Unexpected OAuth lookup") }
        assertEquals("example.org:8443", direct?.host)
        assertEquals("sam", direct?.profile)
        assertNull(direct?.token)
        assertNull(PhoneState.parse("work", origin, "sam", "unknown", allowed).selection)
    }

    @Test fun `pending sign-in shows the phone selection without opening a direct socket`() = runTest {
        val account = checkNotNull(PhoneState.parse("work", origin, "sam", "pending", emptySet()).selection)
        assertEquals(origin, account.origin)
        assertNull(account.credentials { error("No authorization while pending") })
    }

    @Test fun `OAuth uses only the selected watch grant and rejects a changed port or profile`() = runTest {
        val selected = checkNotNull(home.selection)
        val approved = Credentials("example.org:8443", "alex", "watch")
        assertSame(approved, selected.credentials { approved })
        assertNull(selected.credentials { Credentials("example.org", "alex", "watch") })
        assertNull(selected.credentials { Credentials("example.org:8443", "sam", "watch") })
        assertNull(PhoneState.parse("home", origin, "alex", "oauth", emptySet()).selection)
        for (bad in listOf("http://example.org", "$origin/a", "$origin#fragment", "https://name@example.org")) {
            assertNull(PhoneState.parse("home", bad, "alex", "direct", allowed).selection)
        }
    }

    @Test fun `cached selection works offline, switches retain grants and logout revokes them`() = runTest {
        val retained = mutableListOf<Set<String>>()
        val disconnected = mutableListOf<PhoneSelection?>()
        val saved = mutableListOf<PhoneState>()
        val sync = SelectionSync(home, { it }, saved::add, { retained.add(it) }, disconnected::add, {})
        val first = sync.refresh()
        assertEquals(home.selection, first.selection)
        assertSame(first, sync.receive(home))
        sync.receive(work)
        sync.signOut(first) { error("Stale sign-out") }
        assertEquals(work.selection, sync.refresh().selection)
        val returned = sync.receive(home)
        assertNotEquals(first.id, returned.id)
        assertTrue(retained.isEmpty())
        assertEquals(listOf(home.selection, work.selection), disconnected)
        sync.receive(PhoneState.parse("", "", "", "", emptySet()))
        assertNull(sync.refresh().selection)
        assertNull(saved.last().selection)
        assertEquals(listOf(emptySet<String>()), retained)
    }

    @Test fun `a live change cancels authority immediately and beats an older cold-start query`() = runTest {
        val sync = SelectionSync(home, { delay(500); home }, {}, {}, {}, {})
        val cold = async { sync.refresh() }
        delay(10)
        val active = sync.receive(work)
        assertEquals(work.selection, active.selection)
        assertSame(active, cold.await())
    }

    @Test fun `a switch discards a late tile result and an approved reply even if session keys coincide`() = runTest {
        val summary = Summary(1, 0, "private")
        val complication = QueueComplication({ 0L }) {}
        val queue = ForegroundQueue()
        val sync = SelectionSync(home, { it }, {}, {}, {
            complication.clear()
            queue.reset(WatchState(Page.Loading("Checking queue")))
        }, {})
        fun controller(connection: WatchConnection) = object : QueueController {
            val key = Decision("shared", "1", connectionId = connection.id)
            val item = Item(key, "workspace", null, false, "Question")
            override val state = kotlinx.coroutines.flow.MutableStateFlow(WatchState(Page.Queue(summary, item)))
            override fun act(key: Decision, action: Action) = error("Old reply crossed accounts")
        }
        val first = controller(sync.refresh())
        queue.show(first, first.state.value)
        queue.disconnect()
        queue.act(first.key, Action.Reply("old"))
        val tile = async { complication.tileSummary { delay(500); summary } }
        delay(10)
        val second = controller(sync.receive(work))
        queue.show(second, second.state.value)
        queue.act(first.key, Action.Reply("late"))
        assertNull(tile.await())
        assertNull(complication.count(immediate = true) { error("Unexpected fetch") })
    }
}
