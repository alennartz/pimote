package com.pimote.wear

import com.pimote.android.protocol.normalizeUserName
import com.pimote.android.auth.ManagedOAuth.Credentials
import java.util.UUID
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal data class PhoneSelection(val id: String, val origin: String, val profile: String, val access: String, val node: String? = null) {
    val host get() = origin.removePrefix("https://")
    val oauth get() = access == "oauth"

    suspend fun credentials(grant: suspend () -> Credentials?): Credentials? = when (access) {
        "direct" -> Credentials(host, profile, null)
        "oauth" -> grant()?.takeIf { it.host == host && it.profile == profile && it.token != null }
        else -> null
    }
}

internal data class PhoneState(
    val selection: PhoneSelection? = null,
    val allowed: Set<String> = emptySet(),
    val notifications: Boolean = false,
    val previews: String = "[]",
) {
    companion object {
        fun parse(id: String?, origin: String?, profile: String?, access: String?, allowed: Set<String>, node: String? = null): PhoneState {
            val url = origin?.toHttpUrlOrNull()
            if (id.isNullOrBlank() || url == null || !url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() ||
                url.encodedPath != "/" || url.query != null || url.fragment != null || url.toString() != "$origin/" ||
                profile.isNullOrBlank() || profile != normalizeUserName(profile) ||
                access.isNullOrBlank() || access !in listOf("direct", "oauth", "pending") ||
                (access == "oauth" && id !in allowed)) return PhoneState(null, allowed)
            return PhoneState(PhoneSelection(id, origin, profile, access, node), allowed)
        }
    }
}

/** A fresh identity even when switching away and back to the same profile. */
internal class WatchConnection(val selection: PhoneSelection?) {
    val id = UUID.randomUUID().toString()
    private val lock = Mutex()
    private var cached: Credentials? = null

    suspend fun credentials(
        rejected: String? = null,
        request: suspend (PhoneSelection, String?) -> Credentials?,
    ): Credentials? = selection?.credentials {
        lock.withLock {
            val existing = cached
            if (existing != null && existing.token != rejected && existing.expiresAt > System.currentTimeMillis() + 5_000) {
                return@withLock existing
            }
            cached = null
            request(selection, rejected)?.also { cached = it }
        }
    }
}

internal class SelectionSync(
    cached: PhoneState,
    private val readPhone: suspend (PhoneState) -> PhoneState,
    private val save: suspend (PhoneState) -> Unit,
    private val disconnect: (PhoneSelection?) -> Unit,
    private val refreshTile: () -> Unit,
) {
    private val lock = Mutex()
    private var last = cached
    private val current = MutableStateFlow<WatchConnection?>(WatchConnection(cached.selection))
    val connection = current.asStateFlow()

    suspend fun refresh(): WatchConnection {
        val before = lock.withLock { last to current.value }
        val result = readPhone(before.first)
        return lock.withLock {
            // Never roll back an event that arrived while the Data Layer query was in flight.
            if (last !== before.first || current.value !== before.second) checkNotNull(current.value) else apply(result)
        }
    }

    suspend fun receive(state: PhoneState) = lock.withLock { apply(state) }

    private suspend fun apply(next: PhoneState): WatchConnection {
        if (next == last) return checkNotNull(current.value)
        return withContext(NonCancellable) {
            val changed = last.selection != next.selection
            if (changed) {
                current.value = null
                disconnect(last.selection)
            }
            try {
                save(next)
                last = next
                if (changed) current.value = WatchConnection(next.selection)
                checkNotNull(current.value)
            } catch (e: Exception) {
                if (!changed) disconnect(last.selection)
                current.value = WatchConnection(null)
                last = PhoneState()
                save(last)
                throw e
            } finally {
                if (changed || current.value?.selection == null) refreshTile()
            }
        }
    }
}
