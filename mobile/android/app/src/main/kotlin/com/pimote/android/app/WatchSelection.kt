package com.pimote.android.app

import android.content.Context
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import com.pimote.android.net.PhoneAccess
import com.pimote.android.settings.Settings
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONObject

/** Only routing data and opaque local IDs cross the Wear Data Layer. */
internal data class WatchSelection(
    val id: String,
    val origin: String,
    val profile: String,
    val access: String,
    val allowed: List<String>,
) {
    companion object {
        fun from(servers: List<Settings.Config>, current: Settings.Config?, grants: Map<String, Boolean>): WatchSelection? {
            val oauth = servers.filter { it.oauth }
            // Don't evict a watch grant while the phone's Keystore is still loading.
            if (oauth.any { it.id !in grants }) return null
            val allowed = oauth.filter { grants[it.id] == true }.map { it.id }.sorted()
            if (current != null && current !in servers) return null
            val server = current?.takeIf { it.pimoteOrigin.startsWith("https://") }
            if (server == null || (server.oauth && server.id !in allowed)) {
                return WatchSelection("", "", "", "", allowed)
            }
            val access = when {
                server.oauth -> "oauth"
                server.direct -> "direct"
                else -> "service"
            }
            return WatchSelection(server.id, server.pimoteOrigin, server.user, access, allowed)
        }
    }
}

internal class WatchSync(context: Context, settings: Settings, access: PhoneAccess, scope: CoroutineScope) {
    private val refresh = MutableStateFlow(0L)
    private val report = MutableStateFlow<String?>(null)
    val status = report.asStateFlow()
    @Volatile private var selected: WatchSelection? = null

    init {
        scope.launch {
            settings.loaded.first { it }
            if (settings.loadFailed.value) return@launch
            combine(settings.servers, settings.current, access.signedIn, refresh) { servers, current, grants, revision ->
                WatchSelection.from(servers, current, grants)?.let { it to revision }
            }.filterNotNull().distinctUntilChanged().collect { (selection, revision) ->
                if (selected != selection) report.value = null
                selected = selection
                val data = PutDataMapRequest.create("/pimote/selection")
                data.dataMap.apply {
                    putString("id", selection.id)
                    putString("origin", selection.origin)
                    putString("profile", selection.profile)
                    putString("access", selection.access)
                    putStringArrayList("allowed", ArrayList(selection.allowed))
                    if (revision != 0L) putLong("requested", revision)
                }
                try {
                    if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) != ConnectionResult.SUCCESS) {
                        report.value = "Watch sync requires Google Play services"
                        return@collect
                    }
                    val sent = Wearable.getDataClient(context).putDataItem(data.asPutDataRequest().setUrgent())
                    Tasks.await(sent, 10, TimeUnit.SECONDS)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    report.value = "Watch sync unavailable"
                }
            }
        }
    }

    fun publish() { refresh.update { maxOf(it + 1, System.currentTimeMillis()) } }

    fun acknowledge(payload: ByteArray) {
        val selection = selected ?: return
        if (payload.size > 4096 || selection.id.isEmpty()) return
        val data = runCatching { JSONObject(payload.decodeToString()) }.getOrNull() ?: return
        if (data.optString("origin") != selection.origin || data.optString("profile") != selection.profile) return
        report.value = when (data.optString("status")) {
            "ready" -> "Watch connected"
            "sign-in" -> "Open Pimote on your watch to authorize it"
            "received" -> report.value?.takeUnless { it == "Watch sync unavailable" } ?: "Watch synced"
            else -> return
        }
    }
}

class WatchRequests : WearableListenerService() {
    override fun onMessageReceived(event: MessageEvent) {
        val sync = pimoteContainer.watchSync
        when (event.path) {
            "/pimote/request-selection" -> sync.publish()
            "/pimote/selection-status" -> sync.acknowledge(event.data)
        }
    }
}
