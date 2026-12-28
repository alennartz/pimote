package com.pimote.android.voice

import com.pimote.android.util.L
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject

internal const val CONTROL_PROTOCOL_VERSION = 1

internal class SpeechmuxControl(
    private val scope: CoroutineScope,
    private val json: Json,
    private val setSpeakerMute: (Boolean) -> Unit,
    private val send: (String) -> Unit,
    private val stablePlayhead: suspend () -> Long,
) {
    @Volatile var hasAudioTrack = false
    private var paused = false
    private var tail: Job? = null

    fun receive(text: String) {
        if (!scope.isActive) return
        val frame = try {
            json.parseToJsonElement(text).jsonObject
        } catch (_: IllegalArgumentException) {
            L.w("Peer", "control DC: unparseable frame (len=${text.length})")
            return
        }
        if (frame["v"] != JsonPrimitive(CONTROL_PROTOCOL_VERSION)) {
            L.d("Peer", "control DC: ignoring unsupported version")
            return
        }
        when (frame["type"]) {
            JsonPrimitive("interrupt") -> discardTail()
            JsonPrimitive("flush_output") -> {
                val abort = frame.id("abort_id") ?: return
                val barrier = frame.id("barrier_id") ?: return
                if (!discardTail()) return
                // Send off libwebrtc's callback thread, without waiting for the tail or a playhead probe.
                scope.launch {
                    send("""{"v":$CONTROL_PROTOCOL_VERSION,"type":"output_flushed","abort_id":$abort,"barrier_id":$barrier}""")
                }
            }
            JsonPrimitive("prepare_turn") -> {
                val request = (frame["request_id"] as? JsonPrimitive)?.intOrNull ?: return
                scope.launch {
                    val samples = stablePlayhead()
                    send("""{"v":$CONTROL_PROTOCOL_VERSION,"type":"turn_ready","request_id":$request,"played_samples_48k":$samples}""")
                }
            }
            else -> L.d("Peer", "control DC: ignoring unknown type=${frame["type"]}")
        }
    }

    private fun JsonObject.id(name: String): ULong? {
        val value = this[name] as? JsonPrimitive ?: return null
        if (value.isString) return null
        return value.content.toULongOrNull()?.takeIf { it.toString() == value.content }
    }

    @Synchronized
    fun pausePlayback(pause: Boolean) {
        paused = pause
        if (tail == null) applyMute(pause)
    }

    private fun applyMute(muted: Boolean): Boolean {
        if (!scope.isActive) return false
        return try {
            setSpeakerMute(muted)
            true
        } catch (error: RuntimeException) {
            L.w("Peer", "Unable to set playback mute=$muted", error)
            false
        }
    }

    // There is no app PCM queue. The per-call JavaAudioDeviceModule keeps draining
    // WebRTC and replaces decoded PCM with silence before AudioTrack.write. We can
    // confirm that gate is installed, not reclaim samples already handed to Android.
    @Synchronized
    private fun discardTail(): Boolean {
        if (!hasAudioTrack) return true
        if (!applyMute(true)) return false
        tail?.cancel()
        tail = scope.launch {
            delay(120)
            synchronized(this@SpeechmuxControl) {
                if (tail === coroutineContext[Job] && isActive) {
                    tail = null
                    if (!paused) applyMute(false)
                }
            }
        }
        return true
    }
}
