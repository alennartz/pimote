package com.pimote.android.net

import android.content.Context
import com.pimote.android.auth.ManagedOAuth
import com.pimote.android.settings.Settings
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.OkHttpClient

internal const val PHONE_CALLBACK = "com.pimote.android:/oauth/callback"

/** The connection ID belongs to one immutable origin/profile pair, never the foreground tab. */
internal class PhoneAccess(private val context: Context, private val settings: Settings, scope: CoroutineScope) {
    private val grants = MutableStateFlow<Map<String, Boolean>>(emptyMap())
    val signedIn = grants.asStateFlow()

    init {
        scope.launch {
            settings.loaded.first { it }
            for (config in settings.servers.value.filter { it.oauth }) {
                val saved = grant(config.id).isSignedIn()
                grants.update { if (config.id in it) it else it + (config.id to saved) }
            }
        }
    }

    private fun grant(id: String) = ManagedOAuth(context, id)

    suspend fun signIn(config: Settings.Config, authorize: suspend (HttpUrl) -> String) {
        require(config.id.isNotBlank() && config in settings.servers.value)
        val account = grant(config.id)
        account.login(config.pimoteOrigin, PHONE_CALLBACK, "Pimote Android", authorize = authorize)
        withContext(NonCancellable) {
            try {
                check(config in settings.servers.value)
                if (!config.oauth) {
                    settings.save(config.copy(oauth = true, accessClientId = null, accessClientSecret = null))
                }
                grants.update { it + (config.id to true) }
            } catch (failure: Exception) {
                clear(config.id)
                throw failure
            }
        }
    }

    suspend fun clear(id: String) {
        grant(id).signOut()
        grants.update { it + (id to false) }
    }

    fun client(config: Settings.Config, signaling: Boolean = false): OkHttpClient =
        AccessAuthInterceptor.client(config, signaling) { rejected ->
            val account = grant(config.id)
            val token = try {
                if (rejected == null) account.accessToken() else account.refresh(rejected)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                throw IOException("Couldn’t refresh sign-in. Check your connection.")
            }
            if (token == null) {
                grants.update { it + (config.id to false) }
                throw IOException("Sign in again in Pimote on your phone.")
            }
            token
        }
}
