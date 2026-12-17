package com.pimote.wear.tile

import android.content.ComponentName
import android.content.Context
import android.os.SystemClock
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import com.pimote.wear.SignInRequired
import com.pimote.wear.Summary
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

private const val FRESH_MS = 10 * 60_000L

internal class QueueComplication(
    private val now: () -> Long,
    private val requestUpdate: () -> Unit,
) {
    constructor(context: Context) : this(
        SystemClock::elapsedRealtime,
        ComplicationDataSourceUpdateRequester.create(
            context, ComponentName(context, QueueShortcutService::class.java),
        )::requestUpdateAll,
    )

    private class Snapshot(val summary: Summary?, val at: Long, val revision: Any? = Any()) {
        val count = summary?.let { it.waiting + it.done }
    }

    private val refresh = Mutex()
    @Volatile private var latest: Snapshot? = null

    @Synchronized
    fun publish(summary: Summary?, stillCurrent: () -> Boolean = { true }) {
        if (!stillCurrent()) return
        val previous = latest
        val next = Snapshot(summary, now())
        latest = next
        if (previous == null || previous.count != next.count) requestUpdate()
    }

    fun clear() = publish(null)

    suspend fun tileSummary(fetch: suspend () -> Summary?): Summary? {
        val before = latest?.revision
        val summary = authorizedSummary(fetch)
        return synchronized(this) {
            if (latest?.revision === before) publish(summary)
            latest?.summary
        }
    }

    suspend fun count(immediate: Boolean = false, fetch: suspend () -> Summary?): Int? {
        if (immediate) return fresh()?.count
        val before = latest
        val result = try {
            withTimeoutOrNull(4_000) {
                refresh.withLock { fresh() ?: storeResponse(before, Snapshot(authorizedSummary(fetch), now())) }
            }
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            null
        }
        // Throttle failed lookups without discarding a slower Tile response.
        return (result ?: storeResponse(before, Snapshot(null, now(), before?.revision))).count
    }

    private suspend fun authorizedSummary(fetch: suspend () -> Summary?) = try {
        fetch()
    } catch (_: SignInRequired) {
        null
    }

    private fun fresh() = latest?.takeIf { now() - it.at < FRESH_MS }

    // A foreground update or sign-out always wins over an older network request.
    @Synchronized
    private fun storeResponse(before: Snapshot?, response: Snapshot): Snapshot {
        if (latest === before) latest = response
        return checkNotNull(latest)
    }
}
