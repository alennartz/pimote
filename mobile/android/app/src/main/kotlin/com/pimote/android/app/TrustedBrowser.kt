package com.pimote.android.app

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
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
    val connection = Verification(origin)
    try {
        if (!CustomTabsClient.bindCustomTabsService(this, provider, connection)) return false
        try {
            val session = withTimeoutOrNull(10_000) { connection.verified.await() } ?: return false
            lifecycle.withResumed {
                val builder = TrustedWebActivityIntentBuilder(url)
                if (files.isNotEmpty()) builder.shareFiles(origin, files)
                builder.build(session).launchTrustedWebActivity(this)
            }
            return true
        } finally {
            unbindService(connection)
        }
    } catch (_: ActivityNotFoundException) {
        return false
    } catch (_: SecurityException) {
        return false
    }
}

private class Verification(private val origin: Uri) : CustomTabsServiceConnection() {
    val verified = CompletableDeferred<CustomTabsSession?>()
    private var session: CustomTabsSession? = null

    override fun onCustomTabsServiceConnected(name: ComponentName, client: CustomTabsClient) {
        client.warmup(0)
        val callback = object : CustomTabsCallback() {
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

    override fun onServiceDisconnected(name: ComponentName) {
        verified.complete(null)
    }
}
