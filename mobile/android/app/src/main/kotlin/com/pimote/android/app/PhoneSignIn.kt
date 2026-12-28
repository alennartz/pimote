package com.pimote.android.app

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.activity.viewModels
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.lifecycle.withResumed
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.ComponentActivity
import androidx.browser.auth.AuthTabIntent
import androidx.browser.customtabs.CustomTabsClient
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.pimote.android.auth.ManagedOAuth
import com.pimote.android.net.PHONE_CALLBACK
import com.pimote.android.settings.Settings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Only the browser request crosses Activity recreation. The PKCE verifier stays in memory. */
internal class PhoneSignIn(private val app: AppContainer) : ViewModel() {
    private val pending = MutableStateFlow<String?>(null)
    private val problem = MutableStateFlow<String?>(null)
    val error = problem.asStateFlow()
    val active = pending.asStateFlow()
    val requests = Channel<Uri>(Channel.RENDEZVOUS)
    val notices = Channel<String>(Channel.CONFLATED)
    private var result: CompletableDeferred<String?>? = null

    private enum class Mode { Manual, Automatic, RefreshOnly }
    private var automatic: Job? = null

    suspend fun beforeOpen(server: Settings.Config, restored: Boolean, supportsAuth: () -> Boolean) {
        if (pending.value != server.id) automatic?.cancelAndJoin()
        // A restored destination already started its check. Rejoin across rotation; if
        // the process died, the verifier is gone, so just continue to the destination.
        if (!restored && pending.value == null && server.oauth && !server.signedOut) {
            automatic = start(server, if (supportsAuth()) Mode.Automatic else Mode.RefreshOnly)
        }
        pending.first { it == null }
    }

    fun cancelOpening() { automatic?.cancel() }

    fun start(server: Settings.Config) { start(server, Mode.Manual) }

    private fun start(server: Settings.Config, mode: Mode): Job? {
        if (pending.value != null || app.callServerId == server.id) return null
        pending.value = server.id
        return viewModelScope.launch {
            val reply = CompletableDeferred<String?>()
            result = reply
            try {
                if (mode != Mode.Manual && (!app.access.needsSignIn(server) || mode == Mode.RefreshOnly)) return@launch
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
                if (mode == Mode.Manual) problem.value = e.message
            } catch (_: Exception) {
                if (mode == Mode.Manual && (!reply.isCompleted || reply.await() != null)) {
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

private fun ComponentActivity.authProvider() =
    trustedBrowser()?.takeIf { CustomTabsClient.isAuthTabSupported(this, it) }

internal fun ComponentActivity.supportsSignIn() = try {
    authProvider() != null
} catch (_: Exception) {
    false
}

internal fun ComponentActivity.launchSignIn(url: Uri, launcher: ActivityResultLauncher<Intent>) {
    val provider = authProvider() ?: error("No compatible browser")
    val tab = AuthTabIntent.Builder().build()
    tab.intent.setPackage(provider)
    tab.launch(launcher, url, PHONE_CALLBACK.substringBefore(':'))
}

internal fun ComponentActivity.bindPhoneSignIn(): PhoneSignIn {
    val signIn by viewModels<PhoneSignIn> { viewModelFactory { initializer { PhoneSignIn(pimoteContainer) } } }
    val authTab = AuthTabIntent.registerActivityResultLauncher(this) { result ->
        signIn.receive(result.resultUri.takeIf { result.resultCode == AuthTabIntent.RESULT_OK })
    }
    lifecycleScope.launch {
        repeatOnLifecycle(Lifecycle.State.RESUMED) {
            launch {
                for (url in signIn.requests) {
                    try {
                        launchSignIn(url, authTab)
                    } catch (_: Exception) {
                        signIn.receive(null)
                        Toast.makeText(this@bindPhoneSignIn, "Use a browser that supports Android Auth Tabs.", Toast.LENGTH_LONG).show()
                    }
                }
            }
            launch {
                for (message in signIn.notices) Toast.makeText(this@bindPhoneSignIn, message, Toast.LENGTH_SHORT).show()
            }
        }
    }
    return signIn
}

class SignInActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val signIn = bindPhoneSignIn()
        lifecycleScope.launch {
            if (savedInstanceState == null) {
                val settings = pimoteContainer.settings
                settings.loaded.first { it }
                val id = intent.getStringExtra("serverId")
                settings.servers.value.find { it.id == id }?.let { signIn.start(it) }
            }
            signIn.active.first { it == null }
            lifecycle.withResumed {
                signIn.error.value?.let { Toast.makeText(this@SignInActivity, it, Toast.LENGTH_LONG).show() }
                finish()
            }
        }
    }
}
