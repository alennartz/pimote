package com.pimote.android.app

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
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
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject
import kotlin.coroutines.resume

internal fun Settings.Config.notificationStatus(status: Map<String, String>) =
    if (!notifications) "Off" else when (val value = status[id]) {
        "On" -> "Subscribed"
        null, "Off" -> "Checking subscription…"
        else -> value
    }

internal class PhoneSettings(private val app: AppContainer, private val config: Settings.Config) {
    companion object {
        private val accessActions = setOf("settings.signIn", "settings.signOut", "settings.resetCalls")
        val actions = accessActions + setOf(
            "settings.servers",
            "settings.browser", "settings.watch", "settings.drive", "settings.permission", "settings.notifications",
        )
    }

    private val settings = app.settings
    private val push = app.nativePush
    private val error = MutableStateFlow<String?>(null)

    fun saved() = settings.servers.value.find {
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
            .put("siteCalls", server.siteCalls)
            .put("notifications", server.notifications)
            .put("notificationStatus", server.notificationStatus(push.status.value))
            .put("permission", push.permission.value)
            .put("watch", watch ?: JSONObject.NULL)
            .put("error", error.value)
    }

    suspend fun open(activity: ComponentActivity, action: String, data: JSONObject) {
        val server = saved() ?: return
        error.value = null
        if (action in accessActions && app.callServerId == server.id) {
            error.value = "End the call before changing phone access."
            return
        }
        fun deviceReady() = settings.current.value?.let {
            it.id == server.id && it.hasRequiredGrant(app.access.signedIn.value)
        } == true
        try {
            when (action) {
                "settings.servers" -> activity.startActivity(Intent(activity, ServerPickerActivity::class.java))
                "settings.signIn" -> activity.startActivity(
                    Intent(activity, SignInActivity::class.java).putExtra("serverId", server.id),
                )
                "settings.signOut" -> if (server.oauth && confirmSignOut(activity, server)) {
                    saved()?.let { app.access.signOut(it) }
                }
                "settings.resetCalls" -> settings.setSiteCalls(server.id, false)
                "settings.browser" -> activity.startActivity(
                    Intent(Intent.ACTION_VIEW, Uri.parse(server.pimoteOrigin)).addCategory(Intent.CATEGORY_BROWSABLE),
                )
                "settings.watch" -> if (deviceReady()) app.watchSync.publish()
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

    private suspend fun confirmSignOut(activity: ComponentActivity, server: Settings.Config) =
        suspendCancellableCoroutine { result ->
            val dialog = AlertDialog.Builder(activity)
                .setTitle("Sign out on this phone?")
                .setMessage("This turns off calls, alerts and watch access for ${server.user} on ${server.pimoteOrigin}.")
                .setPositiveButton("Sign out") { _, _ -> result.resume(true) }
                .setNegativeButton("Cancel") { _, _ -> result.resume(false) }
                .setOnCancelListener { result.resume(false) }
                .show()
            result.invokeOnCancellation { dialog.dismiss() }
        }
}
