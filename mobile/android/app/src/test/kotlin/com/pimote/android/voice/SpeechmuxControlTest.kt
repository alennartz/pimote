package com.pimote.android.voice

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SpeechmuxControlTest {
    private class Call(scope: CoroutineScope) {
        var muted = false
        var failMute = false
        val sent = mutableListOf<Pair<JsonObject, Boolean>>()
        val control = SpeechmuxControl(
            scope = scope,
            json = Json,
            setSpeakerMute = {
                check(!failMute)
                muted = it
            },
            send = { sent += Json.parseToJsonElement(it).jsonObject to muted },
            stablePlayhead = { delay(600); 384960L },
        ).apply { hasAudioTrack = true }
    }

    private val flush = """{"v":1,"type":"flush_output","abort_id":7,"barrier_id":9}"""
    private val ack = Json.parseToJsonElement("""{"v":1,"type":"output_flushed","abort_id":7,"barrier_id":9}""")

    @Test
    fun `flush independently gates audio and replies before a pending turn probe or the 175 ms deadline`() = runTest {
        val call = Call(this)
        call.control.receive("""{"v":1,"type":"prepare_turn","request_id":17}""")
        runCurrent()
        call.control.receive(flush)
        runCurrent()
        assertEquals(listOf(ack to true), call.sent)
        advanceTimeBy(175)
        assertFalse(call.muted)
        advanceTimeBy(500)
        val ready = Json.parseToJsonElement("""{"v":1,"type":"turn_ready","request_id":17,"played_samples_48k":384960}""")
        assertEquals(listOf(ack to true, ready to false), call.sent)
    }

    @Test
    fun `overlapping interrupt and flushes keep their own ids and only the last timer reopens output`() = runTest {
        val call = Call(this)
        call.control.receive("""{"v":1,"type":"interrupt"}""")
        advanceTimeBy(60)
        assertTrue(call.muted)
        assertTrue(call.sent.isEmpty())
        call.control.receive(flush)
        advanceTimeBy(80)
        assertTrue(call.muted)
        call.control.receive("""{"v":1,"type":"flush_output","abort_id":18446744073709551615,"barrier_id":4294967297}""")
        advanceTimeBy(80)
        val second = Json.parseToJsonElement("""{"v":1,"type":"output_flushed","abort_id":18446744073709551615,"barrier_id":4294967297}""")
        assertEquals(listOf(ack to true, second to true), call.sent)
        assertTrue(call.muted)
        advanceTimeBy(60)
        assertFalse(call.muted)
    }

    @Test
    fun `call hold and tail discard cannot release each other`() = runTest {
        val call = Call(this)
        call.control.pausePlayback(true)
        call.control.receive(flush)
        advanceTimeBy(150)
        assertTrue(call.muted)
        assertEquals(listOf(ack to true), call.sent)
        call.control.receive(flush)
        call.control.pausePlayback(false)
        assertTrue(call.muted)
        advanceTimeBy(150)
        assertFalse(call.muted)
    }

    @Test
    fun `invalid or incomplete requests do not touch output and a failed discard is not acknowledged`() = runTest {
        val call = Call(this)
        for (frame in listOf(
            """{"v":2,"type":"flush_output","abort_id":7,"barrier_id":9}""",
            """{"v":1,"type":"flush_output","abort_id":7}""",
            """{"v":1,"type":"flush_output","barrier_id":9}""",
            """{"v":1,"type":"flush_output","abort_id":"7","barrier_id":9}""",
            """{"v":1,"type":"flush_output","abort_id":7,"barrier_id":-1}""",
            """{"v":1,"type":"flush_output","abort_id":{},"barrier_id":9}""",
        )) call.control.receive(frame)
        runCurrent()
        assertFalse(call.muted)
        call.failMute = true
        call.control.receive(flush)
        runCurrent()
        assertTrue(call.sent.isEmpty())
    }

    @Test
    fun `no inbound track means nothing to discard and the first cue stays audible`() = runTest {
        val call = Call(this)
        call.control.hasAudioTrack = false
        call.control.receive(flush)
        runCurrent()
        call.control.hasAudioTrack = true
        assertEquals(listOf(ack to false), call.sent)
        assertFalse(call.muted)
    }

    @Test
    fun `disconnect cancels pending sends and restores`() = runTest {
        val call = Call(backgroundScope)
        call.control.receive(flush)
        backgroundScope.cancel()
        advanceTimeBy(200)
        assertTrue(call.sent.isEmpty())
        assertTrue(call.muted)
    }
}
