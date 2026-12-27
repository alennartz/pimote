package com.pimote.wear

import android.content.Context
import android.net.Uri
import com.pimote.android.auth.WatchAccess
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
        map.getStringArrayList("allowed").orEmpty().toSet(), uri.host,
    ).copy(notifications = map.getBoolean("notifications"), previews = map.getString("previews") ?: "[]")
}.getOrDefault(PhoneState())

internal class PhoneLink(private val context: WearApp) {
    private val prefs = context.getSharedPreferences("phone", Context.MODE_PRIVATE)

    val notifications = MutableStateFlow(prefs.getBoolean("notifications", false))

    private fun available() = GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS

    fun cached() = PhoneState.parse(
        prefs.getString("id", null), prefs.getString("origin", null), prefs.getString("profile", null),
        prefs.getString("access", null), prefs.getStringSet("allowed", emptySet()).orEmpty(),
        prefs.getString("node", null),
    )

    suspend fun credentials(account: WatchConnection, rejected: String? = null) =
        account.credentials(rejected) { selection, token ->
            val node = checkNotNull(selection.node)
            val request = WatchAccess(selection.id, selection.origin, selection.profile, token)
            val reply = withTimeoutOrNull(12_000) {
                Wearable.getMessageClient(context).sendRequest(node, WatchAccess.PATH, request.request()).await()
            } ?: error("Phone unavailable")
            request.credentials(reply)
        }

    fun save(state: PhoneState) {
        val selection = state.selection
        val enabled = state.notifications && selection != null && selection.access != "pending"
        notifications.value = enabled
        context.alerts.sync(state)
        prefs.edit().putString("id", selection?.id).putString("origin", selection?.origin)
            .putString("profile", selection?.profile).putString("access", selection?.access)
            .putString("node", selection?.node)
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
        if (status == "ready" || status == "received") {
            payload.put("alerts", selection.access != "pending" && context.alerts.allowed())
        }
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
                    // Leave the watch disconnected until the next sync.
                }
            }
        }
    }
}
