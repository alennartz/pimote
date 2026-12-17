package com.pimote.wear

import android.content.Context
import android.net.Uri
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.DataItem
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

private const val PATH = "/pimote/selection"

private fun DataItem.phoneState(): PhoneState = runCatching {
    val map = DataMapItem.fromDataItem(this).dataMap
    PhoneState.parse(
        map.getString("id"), map.getString("origin"), map.getString("profile"), map.getString("access"),
        map.getStringArrayList("allowed").orEmpty().toSet(),
    ).copy(notifications = map.getBoolean("notifications"), previews = map.getString("previews") ?: "[]")
}.getOrDefault(PhoneState())

internal class PhoneLink(private val context: WearApp) {
    private val prefs = context.getSharedPreferences("phone", Context.MODE_PRIVATE)

    val notifications = MutableStateFlow(prefs.getBoolean("notifications", false))

    private fun available() = GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS

    fun cached() = PhoneState.parse(
        prefs.getString("id", null), prefs.getString("origin", null), prefs.getString("profile", null),
        prefs.getString("access", null), prefs.getStringSet("allowed", emptySet()).orEmpty(),
    )

    suspend fun save(state: PhoneState) {
        val selection = state.selection
        val enabled = state.notifications && selection != null && selection.access != "pending"
        notifications.value = enabled
        val signedIn = enabled && (selection?.oauth != true || context.auth(selection).isSignedIn())
        context.alerts.sync(if (signedIn) state else PhoneState())
        prefs.edit().putString("id", selection?.id).putString("origin", selection?.origin)
            .putString("profile", selection?.profile).putString("access", selection?.access)
            .putStringSet("allowed", state.allowed).putBoolean("notifications", enabled).apply()
    }

    // The Data Layer keeps the last item locally, even with the phone out of range.
    // Missing data or unavailable Play services is distinct from an explicit empty item.
    suspend fun read(cached: PhoneState): PhoneState {
        val items = try {
            if (!available()) return cached
            withTimeoutOrNull(1_500) {
                Wearable.getDataClient(context).getDataItems(Uri.parse("wear://*$PATH"), DataClient.FILTER_LITERAL)
                    .continueWith { result ->
                        val data = result.result
                        try {
                            data.map { it.phoneState() }
                        } finally {
                            data.release()
                        }
                    }.await()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        return if (items.isNullOrEmpty()) cached else items.singleOrNull() ?: PhoneState()
    }

    fun requestSelection() = send("/pimote/request-selection", byteArrayOf())

    fun report(selection: PhoneSelection, status: String) {
        val payload = JSONObject().put("origin", selection.origin).put("profile", selection.profile).put("status", status)
        if (status == "ready") payload.put("alerts", context.alerts.allowed())
        send("/pimote/selection-status", payload.toString().toByteArray())
    }

    private fun send(path: String, payload: ByteArray) {
        runCatching {
            if (!available()) return
            val messages = Wearable.getMessageClient(context)
            Wearable.getNodeClient(context).connectedNodes.addOnSuccessListener { nodes ->
                for (node in nodes) messages.sendMessage(node.id, path, payload)
            }
        }
    }
}

class SelectionListener : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        val app = application as WearApp
        for (event in events) {
            if (event.dataItem.uri.path != PATH) continue
            val state = if (event.type == DataEvent.TYPE_CHANGED) event.dataItem.phoneState() else PhoneState()
            // The listener's worker thread owns these events until the callback returns.
            runBlocking {
                try {
                    app.selection.receive(state)
                    state.selection?.let { app.phone.report(it, "received") }
                } catch (_: Exception) {
                    // Sign-out failed; leave the watch disconnected until the next sync.
                }
            }
        }
    }
}
