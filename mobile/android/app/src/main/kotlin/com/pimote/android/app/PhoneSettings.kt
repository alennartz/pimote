package com.pimote.android.app

import android.Manifest
import android.content.Intent
import android.os.Build
import android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS
import android.provider.Settings.EXTRA_APP_PACKAGE
import androidx.activity.ComponentActivity
import com.pimote.android.settings.Settings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.onStart
import org.json.JSONObject

internal enum class PhoneMenuDestination { Servers, Profile, Watch }
internal data class PhoneMenuEntry(val destination: PhoneMenuDestination, val serverId: String)

private const val MENU_ACTION = "com.pimote.android.OPEN_SETTINGS"

internal fun Intent.phoneMenuEntry(): PhoneMenuEntry? {
    if (action != MENU_ACTION) return null
    val destination = PhoneMenuDestination.entries.find { it.name == getStringExtra("destination") } ?: return null
    return PhoneMenuEntry(destination, getStringExtra("serverId") ?: return null)
}

internal fun Settings.Config.notificationStatus(status: Map<String, String>) =
    if (!notifications) "Off" else when (val value = status[id]) {
        "On" -> "Subscribed"
        null, "Off" -> "Checking subscription…"
        else -> value
    }

internal class PhoneSettings(private val app: AppContainer, private val config: Settings.Config) {
    private val settings = app.settings
    private val push = app.nativePush
    private val error = MutableStateFlow<String?>(null)

    private fun saved() = settings.servers.value.find {
        it.id == config.id && it.pimoteOrigin == config.pimoteOrigin && it.user == config.user
    }

    val state: Flow<JSONObject> = combine(
        settings.servers, settings.current, app.access.signedIn, push.status, push.permission, app.watchSync.status, error,
    ) { snapshot() }.distinctUntilChangedBy { it.toString() }.onStart { push.refreshPermission() }

    private fun snapshot(): JSONObject {
        val server = saved() ?: return JSONObject()
        val current = settings.current.value?.id == server.id
        val access = when {
            !server.oauth -> "network"
            server.hasRequiredGrant(app.access.signedIn.value) -> "signedIn"
            else -> "signedOut"
        }
        val watch = if (current && access != "signedOut") app.watchSync.status.value?.forServer(server.id) else null
        return JSONObject()
            .put("user", server.user)
            .put("current", current)
            .put("access", access)
            .put("notifications", server.notifications)
            .put("notificationStatus", server.notificationStatus(push.status.value))
            .put("permission", push.permission.value)
            .put("watch", watch ?: JSONObject.NULL)
            .put("error", error.value)
    }

    suspend fun open(activity: ComponentActivity, action: String, data: JSONObject) {
        val server = saved() ?: return
        error.value = null
        fun menu(destination: PhoneMenuDestination) {
            activity.startActivity(Intent(activity, PhoneMenuActivity::class.java).setAction(MENU_ACTION)
                .putExtra("destination", destination.name).putExtra("serverId", server.id))
        }
        fun deviceReady() = settings.current.value?.let {
            it.id == server.id && it.hasRequiredGrant(app.access.signedIn.value)
        } == true
        try {
            when (action) {
                "settings.servers" -> menu(PhoneMenuDestination.Servers)
                "settings.profile" -> menu(PhoneMenuDestination.Profile)
                "settings.watch" -> if (deviceReady()) menu(PhoneMenuDestination.Watch)
                "settings.drive" -> if (deviceReady()) {
                    activity.awaitCallPermissions()
                    if (deviceReady()) activity.startActivity(Intent(activity, DriveActivity::class.java))
                }
                "settings.permission" -> activity.startActivity(
                    Intent(ACTION_APP_NOTIFICATION_SETTINGS).putExtra(EXTRA_APP_PACKAGE, activity.packageName),
                )
                "settings.notifications" -> {
                    val enabled = data.opt("enabled") as? Boolean ?: return
                    if (enabled && !server.hasRequiredGrant(app.access.signedIn.value)) {
                        error.value = "Sign in on this phone to enable notifications."
                        return
                    }
                    settings.setNotifications(server.id, enabled)
                    if (enabled && Build.VERSION.SDK_INT >= 33 && !push.permission.value) {
                        activity.awaitPermissions(Manifest.permission.POST_NOTIFICATIONS)
                        push.refreshPermission()
                    }
                }
            }
        } catch (e: CancellationException) {
            if (!activity.isFinishing) error.value = "Couldn’t update phone settings. Try again."
            throw e
        } catch (_: Exception) {
            error.value = "Couldn’t update phone settings. Try again."
        }
    }
}
