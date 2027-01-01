package com.pimote.wear.tile

import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.MonochromaticImageComplicationData
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import com.pimote.wear.SignInRequired
import com.pimote.wear.Summary
import com.pimote.wear.WearApp
import java.time.Instant
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w227dp-h227dp-round-watch")
class ComplicationTest {
    private val service = Robolectric.buildService(QueueShortcutService::class.java).create().get()

    @Test fun shortTextPreviewShowsACountWithoutACompetingIcon() {
        val preview = service.getPreviewData(ComplicationType.SHORT_TEXT) as ShortTextComplicationData
        assertNotNull(preview.text.getTextAt(service.resources, Instant.EPOCH).toString().toIntOrNull())
        assertNull(preview.monochromaticImage)
    }

    @Test fun liveShortTextShowsActionableConversationsAndStillOpensTheQueue() = runBlocking {
        val queue = (service.application as WearApp).complication
        val request = ComplicationRequest(1, ComplicationType.SHORT_TEXT, false)
        queue.publish(Summary(2, 3, "private workspace"))
        val data = service.onComplicationRequest(request) as ShortTextComplicationData
        assertEquals("5", data.text.getTextAt(service.resources, Instant.EPOCH).toString())
        assertEquals(service.applicationInfo.loadLabel(service.packageManager).toString(), data.title?.getTextAt(service.resources, Instant.EPOCH).toString())
        assertNull(data.monochromaticImage)
        assertNotNull(data.tapAction)

        queue.publish(Summary(0, 0, null))
        val empty = service.onComplicationRequest(request) as ShortTextComplicationData
        assertEquals("0", empty.text.getTextAt(service.resources, Instant.EPOCH).toString())

        queue.clear()
        val signedOut = service.onComplicationRequest(request) as ShortTextComplicationData
        assertNull(signedOut.text.getTextAt(service.resources, Instant.EPOCH).toString().toIntOrNull())
        assertNotNull(signedOut.tapAction)
    }

    @Test fun imageOnlySlotKeepsTheLauncherShortcut() = runBlocking {
        val request = ComplicationRequest(1, ComplicationType.MONOCHROMATIC_IMAGE, false)
        val data = service.onComplicationRequest(request) as MonochromaticImageComplicationData
        assertNotNull(data.tapAction)
    }
}

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ComplicationRefreshTest {
    @Test fun queueAndTileRefreshTheFaceWithoutRefetchingForEachSlot() = runTest {
        val updates = mutableListOf<Unit>()
        val queue = QueueComplication({ testScheduler.currentTime }) { updates.add(Unit) }
        queue.publish(Summary(1, 3, "first"))
        queue.publish(Summary(2, 2, "another"))
        assertEquals(4, queue.count { error("already fresh") })
        queue.tileSummary { Summary(0, 1, "last") }
        assertEquals(1, queue.count { error("already fresh") })
        assertEquals(2, updates.size)

        delay(15 * 60_000L)
        assertNull(queue.count(immediate = true) { fail("immediate requests must not fetch"); null })
        assertEquals(3, queue.count { Summary(2, 1, "next") })
        assertEquals(3, queue.count { error("already fresh") })
        queue.clear()
        queue.clear()
        assertEquals(3, updates.size)
    }

    @Test fun slowRequestsAndRejectedLoginsDoNotDisplayOldCounts() = runTest {
        val queue = QueueComplication({ testScheduler.currentTime }) {}
        queue.publish(Summary(4, 2, "private"))
        delay(15 * 60_000L)
        val start = testScheduler.currentTime
        assertNull(queue.count { awaitCancellation() })
        assertTrue(testScheduler.currentTime - start < 5_000)

        queue.publish(Summary(1, 7, "private"))
        delay(15 * 60_000L)
        assertNull(queue.count { throw SignInRequired() })
    }

    @Test fun slowTileCanStillPublishAfterTheShorterFaceDeadline() = runTest {
        val queue = QueueComplication({ testScheduler.currentTime }) {}
        val summary = Summary(1, 2, "next")
        val tile = async { queue.tileSummary { delay(5_000); summary } }
        assertNull(queue.count { awaitCancellation() })
        assertEquals(summary, tile.await())
        assertEquals(3, queue.count { error("already fresh") })
    }

    @Test fun lateResultsCannotRestoreCountsAfterSignOut() = runTest {
        val queue = QueueComplication({ testScheduler.currentTime }) {}
        val old = Summary(3, 4, "private")
        val face = async { queue.count { delay(500); old } }
        val tile = async { queue.tileSummary { delay(600); old } }
        delay(100)
        queue.clear()
        assertNull(face.await())
        assertNull(tile.await())
        assertNull(queue.count { null })
    }
}
