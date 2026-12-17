package com.pimote.android.app

import android.content.Context
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import com.pimote.android.net.PhoneAccess
import com.pimote.android.notifications.AlertCard
import com.pimote.android.notifications.NotificationTray
import com.pimote.android.notifications.watchIntent
import com.pimote.android.settings.Settings
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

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
            if (server == null) {
                return WatchSelection("", "", "", "", allowed)
            }
            val access = when {
                !server.oauth -> "direct"
                server.id in allowed -> "oauth"
                else -> "pending"
            }
            return WatchSelection(server.id, server.pimoteOrigin, server.user, access, allowed)
        }
    }
}

// Keep the whole snapshot below the Data Layer's 100 KB limit, including selection metadata.
internal fun watchPreviews(config: Settings.Config, cards: List<AlertCard>): String {
    val payload = JSONArray()
    var remaining = 80_000
    for (card in cards.sortedByDescending { it.latest.key.id }) {
        val item = card.latest
        if (card.serverId != config.id || item.key.reason == "download") continue
        val preview = JSONObject()
            .put("token", item.token).put("uri", watchIntent(config, item.key).dataString)
            .put("title", card.title.take(100)).put("body", card.body.take(300))
            .put("summary", card.summary)
        remaining -= preview.toString().toByteArray().size + 1
        if (remaining < 0) break
        payload.put(preview)
    }
    return payload.toString()
}

internal class WatchSync(
    context: Context, settings: Settings, access: PhoneAccess, scope: CoroutineScope, tray: NotificationTray,
) {
    private val prefs = context.getSharedPreferences("watch-alerts", Context.MODE_PRIVATE)
    private val ready = MutableStateFlow(prefs.getString("ready", null))
    private data class Snapshot(val connection: WatchSelection, val revision: Long, val alerts: Boolean, val previews: String)
    private val refresh = MutableStateFlow(0L)
    private val report = MutableStateFlow<String?>(null)
    val status = report.asStateFlow()
    @Volatile private var selected: WatchSelection? = null

    init {
        scope.launch {
            settings.loaded.first { it }
            if (settings.loadFailed.value) return@launch
            val target = combine(settings.servers, settings.current, access.signedIn) { servers, current, grants ->
                WatchSelection.from(servers, current, grants)?.let { it to current }
            }.filterNotNull()
            combine(target, refresh, ready, tray.watchCards) { (selection, config), revision, owner, _ ->
                val enabled = config?.notifications == true && selection.access in listOf("oauth", "direct")
                val route = config?.takeIf { enabled && it.id == owner }
                val cards = withContext(Dispatchers.Main) {
                    tray.routeToWatch(route?.id)
                    tray.watchCards.value
                }
                Snapshot(selection, revision, enabled, if (route != null) watchPreviews(route, cards) else "[]")
            }.distinctUntilChanged().collect { (selection, revision, alerts, previews) ->
                if (selected != selection) report.value = null
                selected = selection
                val data = PutDataMapRequest.create("/pimote/selection")
                data.dataMap.apply {
                    putString("id", selection.id)
                    putString("origin", selection.origin)
                    putString("profile", selection.profile)
                    putString("access", selection.access)
                    putBoolean("notifications", alerts)
                    putString("previews", previews)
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
        val status = data.optString("status")
        if (status == "ready" || status == "sign-in") {
            val id = selection.id.takeIf { status == "ready" && data.optBoolean("alerts") }
            prefs.edit().putString("ready", id).apply()
            ready.value = id
        }
        report.value = when (status) {
            "ready" -> "Watch connected"
            "sign-in" -> "Open Pimote on your watch to authorize it"
            "received" -> report.value?.takeUnless { it == "Watch sync unavailable" } ?: "Watch synced"
            else -> return
        }
    }
}

class WatchRequests : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        for (event in events) {
            val uri = event.dataItem.uri
            if (event.type != DataEvent.TYPE_CHANGED || uri.path?.startsWith("/pimote/opened/") != true) continue
            val token = uri.lastPathSegment ?: continue
            runBlocking(Dispatchers.Main) { pimoteContainer.tray.openedOnWatch(token) }
            Wearable.getDataClient(this).deleteDataItems(uri)
        }
    }

    override fun onMessageReceived(event: MessageEvent) {
        val sync = pimoteContainer.watchSync
        when (event.path) {
            "/pimote/request-selection" -> sync.publish()
            "/pimote/selection-status" -> sync.acknowledge(event.data)
        }
    }
}
