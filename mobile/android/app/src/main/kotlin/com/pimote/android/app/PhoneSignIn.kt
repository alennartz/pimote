package com.pimote.android.app

import android.app.Application
import android.content.Intent
import android.net.Uri
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.ComponentActivity
import androidx.browser.auth.AuthTabIntent
import androidx.browser.customtabs.CustomTabsClient
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.pimote.android.auth.ManagedOAuth
import com.pimote.android.net.PHONE_CALLBACK
import com.pimote.android.settings.Settings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Only the browser request crosses Activity recreation. The PKCE verifier stays in memory. */
internal class PhoneSignIn(application: Application) : AndroidViewModel(application) {
    private val app = application.pimoteContainer
    private val pending = MutableStateFlow<String?>(null)
    private val problem = MutableStateFlow<String?>(null)
    val error = problem.asStateFlow()
    fun dismissError() { problem.value = null }
    val active = pending.asStateFlow()
    val requests = Channel<Uri>(Channel.RENDEZVOUS)
    val notices = Channel<String>(Channel.CONFLATED)
    private var result: CompletableDeferred<String?>? = null

    fun start(server: Settings.Config) {
        if (pending.value != null || app.callServerId == server.id) return
        pending.value = server.id
        viewModelScope.launch {
            val reply = CompletableDeferred<String?>()
            result = reply
            try {
                app.access.signIn(server) { url ->
                    withTimeoutOrNull(300_000) {
                        requests.send(Uri.parse(url.toString()))
                        reply.await()
                    } ?: error("Authorization not completed")
                }
                app.nativePush.refresh()
                notices.trySend("Signed in to ${server.label} for calls and notifications.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: ManagedOAuth.CallbackNotAllowed) {
                problem.value = e.message
            } catch (_: Exception) {
                if (!reply.isCompleted || reply.await() != null) {
                    problem.value = "Couldn’t authorize ${server.label}. Check the connection and make sure the proxy supports OAuth for native apps."
                }
            } finally {
                result = null
                pending.value = null
            }
        }
    }

    fun receive(uri: Uri?) {
        val callback = uri?.takeIf { it.toString().substringBefore('?') == PHONE_CALLBACK && it.fragment == null }
        result?.complete(callback?.encodedQuery)
    }
}

internal fun ComponentActivity.launchSignIn(url: Uri, launcher: ActivityResultLauncher<Intent>) {
    val provider = trustedBrowser() ?: error("No compatible browser")
    check(CustomTabsClient.isAuthTabSupported(this, provider))
    val tab = AuthTabIntent.Builder().build()
    tab.intent.setPackage(provider)
    tab.launch(launcher, url, PHONE_CALLBACK.substringBefore(':'))
}
