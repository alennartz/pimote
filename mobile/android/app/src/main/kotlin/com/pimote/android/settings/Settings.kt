package com.pimote.android.settings

import com.pimote.android.protocol.DEFAULT_USER
import com.pimote.android.protocol.normalizeUserName
import kotlinx.coroutines.flow.StateFlow
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** A saved identity is immutable. Another origin or user always gets a new local ID. */
interface Settings {
    data class Config(
        val pimoteOrigin: String,
        val accessClientId: String? = null,
        val accessClientSecret: String? = null,
        val user: String = DEFAULT_USER,
        val id: String = "",
        val label: String = "",
        val notifications: Boolean = false,
        val signalingOrigin: String? = null,
        val oauth: Boolean = false,
    ) {
        val direct get() = !oauth && accessClientId == null && accessClientSecret == null

        fun hasRequiredGrant(signedIn: Map<String, Boolean>) = !oauth || signedIn[id] == true

        override fun toString() = "Config(id=$id)"
    }

    val loaded: StateFlow<Boolean>
    val loadFailed: StateFlow<Boolean>
    val servers: StateFlow<List<Config>>
    val current: StateFlow<Config?>

    /** An empty ID adds a connection with notifications off. Editing never changes its identity. */
    suspend fun save(config: Config): Config
    suspend fun setNotifications(id: String, enabled: Boolean)
    suspend fun select(id: String): Boolean
    suspend fun remove(id: String)

    /** Reserve an existing, unmodified account from call admission through final release. */
    fun pin(id: String): Config?
    fun unpin(id: String)
}

internal class SettingsError(message: String) : IllegalArgumentException(message)

internal fun canonicalOrigin(input: String, allowHttp: Boolean = false): String {
    val raw = input.trim().trimEnd('/')
    val url = raw.toHttpUrlOrNull()
    if (url == null || (!url.isHttps && !allowHttp) || !raw.startsWith("${url.scheme}://", ignoreCase = true) ||
        raw.substringAfter("://").any { it <= ' ' || it in "@/\\?#" }
    ) {
        throw SettingsError("Enter an HTTPS origin without a path or credentials, e.g. https://pimote.example.com")
    }
    return url.toString().removeSuffix("/")
}

internal fun Settings.Config.normalized(): Settings.Config {
    val origin = canonicalOrigin(pimoteOrigin)
    val client = accessClientId?.trim()?.ifEmpty { null }
    val secret = accessClientSecret?.trim()?.ifEmpty { null }
    if (oauth && (client != null || secret != null)) {
        throw SettingsError("Choose either browser sign-in or Access credentials.")
    }
    if ((client == null) != (secret == null)) {
        throw SettingsError("Enter both Access credentials or leave both empty.")
    }
    if (listOfNotNull(client, secret).any { value -> value.any { it !in '!'..'~' } }) {
        throw SettingsError("Access credentials can’t contain spaces or special control characters.")
    }
    return copy(
        pimoteOrigin = origin,
        user = normalizeUserName(user),
        label = label.trim().ifEmpty { origin.substringAfter("://") },
        accessClientId = client,
        accessClientSecret = secret,
        signalingOrigin = signalingOrigin?.takeIf { it.isNotBlank() }?.let { canonicalOrigin(it) }?.takeUnless { it == origin },
    )
}
