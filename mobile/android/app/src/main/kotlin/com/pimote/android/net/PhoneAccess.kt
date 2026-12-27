package com.pimote.android.net

import android.content.Context
import com.pimote.android.BuildConfig
import com.pimote.android.auth.ManagedOAuth
import com.pimote.android.settings.Settings
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.OkHttpClient

internal const val PHONE_CALLBACK = BuildConfig.APPLICATION_ID + ":/oauth/callback"

/** The connection ID belongs to one immutable origin/profile pair, never the foreground tab. */
internal class PhoneAccess(private val context: Context, private val settings: Settings, scope: CoroutineScope) {
    private val grants = MutableStateFlow<Map<String, Boolean>>(emptyMap())
    val signedIn = grants.asStateFlow()

    init {
        scope.launch {
            settings.servers.collect { servers ->
                for (config in servers) {
                    if (!config.oauth || config.id in grants.value) continue
                    val saved = !config.signedOut && grant(config.id).isSignedIn()
                    grants.update { if (config.id in it) it else it + (config.id to saved) }
                }
            }
        }
    }

    private fun grant(id: String) = ManagedOAuth(context, id)

    suspend fun signIn(config: Settings.Config, authorize: suspend (HttpUrl) -> String) {
        require(config.id.isNotBlank() && config in settings.servers.value)
        val account = grant(config.id)
        account.login(config.pimoteOrigin, PHONE_CALLBACK, "Pimote Android", config.user, authorize)
        withContext(NonCancellable) {
            try {
                check(config in settings.servers.value)
                if (!config.oauth || config.signedOut) {
                    settings.save(config.copy(oauth = true, signedOut = false))
                }
                grants.update { it + (config.id to true) }
            } catch (failure: Exception) {
                clear(config.id)
                throw failure
            }
        }
    }

    suspend fun signOut(config: Settings.Config) = withContext(NonCancellable) {
        settings.save(config.copy(signedOut = true))
        clear(config.id)
    }

    suspend fun clear(id: String) {
        grant(id).signOut()
        grants.update { it + (id to false) }
    }

    suspend fun needsSignIn(config: Settings.Config): Boolean =
        config.oauth && !config.signedOut && credentials(config, null) == null && config in settings.servers.value

    suspend fun watchToken(config: Settings.Config, rejected: String?): ManagedOAuth.Credentials? {
        if (config !in settings.servers.value) return null
        return credentials(config, rejected)
    }

    private suspend fun credentials(config: Settings.Config, rejected: String?): ManagedOAuth.Credentials? {
        if (!config.oauth || config.signedOut) return null
        val saved = grant(config.id).credentials(rejectedToken = rejected)
        if (saved == null) grants.update { it + (config.id to false) }
        return saved
    }

    fun client(config: Settings.Config, signalUrl: String? = null): OkHttpClient =
        AccessAuthInterceptor.client(config, signalUrl) { rejected ->
            val token = try {
                credentials(config, rejected)?.token
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                throw IOException("Couldn’t refresh sign-in. Check your connection.")
            }
            token ?: throw IOException("Sign in again in Pimote on your phone.")
        }
}
