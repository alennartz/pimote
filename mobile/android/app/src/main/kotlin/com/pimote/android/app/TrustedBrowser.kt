package com.pimote.android.app

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.annotation.MainThread
import androidx.browser.customtabs.CustomTabsCallback
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsService
import androidx.browser.customtabs.CustomTabsServiceConnection
import androidx.browser.customtabs.CustomTabsSession
import androidx.browser.trusted.TrustedWebActivityIntentBuilder
import androidx.lifecycle.withResumed
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

internal data class PhoneTarget(val serverId: String, val url: Uri)

@MainThread
internal class TrustedBrowserVisibility {
    private val visibleTabs = mutableSetOf<Any>()
    val visible: Boolean get() = visibleTabs.isNotEmpty()

    fun setVisible(tab: Any, visible: Boolean) {
        if (visible) visibleTabs.add(tab) else visibleTabs.remove(tab)
    }
}

internal fun ComponentActivity.trustedBrowser(): String? {
    val service = Intent(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION)
        .addCategory(CustomTabsService.TRUSTED_WEB_ACTIVITY_CATEGORY)
    return listOfNotNull(CustomTabsClient.getPackageName(this, null), "com.android.chrome")
        .firstOrNull { packageManager.resolveService(service.setPackage(it), 0) != null }
}

/** Check the origin on the same browser session that will open the page. */
internal suspend fun ComponentActivity.openVerified(url: Uri, files: List<Uri> = emptyList()): Boolean {
    if (url.scheme != "https" || url.host.isNullOrEmpty() || url.userInfo != null) return false
    val origin = url.buildUpon().path(null).clearQuery().fragment(null).build()
    val provider = trustedBrowser() ?: return false
    val connection = Verification(applicationContext, provider, origin, pimoteContainer.trustedBrowserVisibility)
    try {
        if (!connection.bind()) return false
        val session = withTimeoutOrNull(10_000) { connection.verified.await() } ?: return false
        lifecycle.withResumed {
            val builder = TrustedWebActivityIntentBuilder(url)
            if (files.isNotEmpty()) builder.shareFiles(origin, files)
            builder.build(session).launchTrustedWebActivity(this)
            connection.launched = true
        }
        return true
    } catch (_: ActivityNotFoundException) {
        return false
    } catch (_: SecurityException) {
        return false
    } finally {
        connection.unbind()
    }
}

private class Verification(
    private val context: Context,
    private val provider: String,
    private val origin: Uri,
    private val visibility: TrustedBrowserVisibility,
) : CustomTabsServiceConnection() {
    val verified = CompletableDeferred<CustomTabsSession?>()
    var launched = false
    private var bound = false
    private var session: CustomTabsSession? = null

    fun bind(): Boolean {
        if (!bound) bound = CustomTabsClient.bindCustomTabsService(context, provider, this)
        return bound
    }

    fun unbind() {
        if (!bound) return
        bound = false
        context.unbindService(this)
    }

    override fun onCustomTabsServiceConnected(name: ComponentName, client: CustomTabsClient) {
        if (verified.isCompleted) return
        client.warmup(0)
        val callback = object : CustomTabsCallback() {
            override fun onNavigationEvent(navigationEvent: Int, extras: Bundle?) {
                if (!launched) return
                when (navigationEvent) {
                    TAB_SHOWN -> {
                        // Watch for browser death only while the tab is visible. The tab's
                        // session can still call back after we unbind on TAB_HIDDEN.
                        val monitoring = try { bind() } catch (_: SecurityException) { false }
                        visibility.setVisible(this@Verification, monitoring)
                    }
                    TAB_HIDDEN -> hidden()
                }
            }

            override fun onRelationshipValidationResult(
                relation: Int, requestedOrigin: Uri, result: Boolean, extras: Bundle?
            ) {
                if (relation == CustomTabsService.RELATION_HANDLE_ALL_URLS && requestedOrigin == origin) {
                    verified.complete(if (result) session else null)
                }
            }
        }
        session = client.newSession(callback)
        if (session?.validateRelationship(CustomTabsService.RELATION_HANDLE_ALL_URLS, origin, null) != true) {
            verified.complete(null)
        }
    }

    private fun hidden() {
        visibility.setVisible(this, false)
        unbind()
    }

    override fun onServiceDisconnected(name: ComponentName) {
        verified.complete(null)
        hidden()
    }

    override fun onBindingDied(name: ComponentName) = onServiceDisconnected(name)

    override fun onNullBinding(name: ComponentName) = onServiceDisconnected(name)
}
