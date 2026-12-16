package com.pimote.android.settings

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.pimote.android.auth.SecretVault
import com.pimote.android.protocol.normalizeUserName
import com.pimote.android.util.L
import java.util.Base64
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

private val Context.settingsDataStore by preferencesDataStore(name = "pimote_settings")
private val serverIds = stringSetPreferencesKey("server_ids")
private val phoneId = stringPreferencesKey("phone_server")
private val drivingId = stringPreferencesKey("driving_server")
private val oldOrigin = stringPreferencesKey("pimote_origin")
private val oldUser = stringPreferencesKey("pimote_user")
private val oldClient = stringPreferencesKey("access_client_id")
private val oldSecret = stringPreferencesKey("access_client_secret_blob_b64")

private class Keys(id: String) {
    val origin = stringPreferencesKey("$id.origin")
    val user = stringPreferencesKey("$id.user")
    val label = stringPreferencesKey("$id.label")
    val client = stringPreferencesKey("$id.client")
    val secret = stringPreferencesKey("$id.secret")
    val signaling = stringPreferencesKey("$id.signaling")
    val notifications = booleanPreferencesKey("$id.notifications")

    fun erase(prefs: MutablePreferences) {
        prefs.remove(origin)
        prefs.remove(user)
        prefs.remove(label)
        prefs.remove(client)
        prefs.remove(secret)
        prefs.remove(signaling)
        prefs.remove(notifications)
    }
}

private fun clearLegacy(prefs: MutablePreferences) {
    prefs.remove(oldOrigin)
    prefs.remove(oldUser)
    prefs.remove(oldClient)
    prefs.remove(oldSecret)
}

/** Move the original Calls account, including its sealed bytes, in one DataStore transaction. */
private fun migrate(prefs: MutablePreferences) {
    if (serverIds in prefs) return
    val raw = prefs[oldOrigin] ?: return
    val origin = try {
        canonicalOrigin(raw, allowHttp = true)
    } catch (_: SettingsError) {
        // Never direct credentials from a malformed legacy URL to a guessed origin.
        return
    }
    val id = UUID.randomUUID().toString()
    val keys = Keys(id)
    prefs[keys.origin] = origin
    prefs[keys.label] = origin.substringAfter("://")
    prefs[keys.user] = normalizeUserName(prefs[oldUser])
    prefs[oldClient]?.let { prefs[keys.client] = it }
    prefs[oldSecret]?.let { prefs[keys.secret] = it }
    clearLegacy(prefs)
    prefs[serverIds] = setOf(id)
    prefs[phoneId] = id
    prefs[drivingId] = id
}

class SettingsImpl internal constructor(
    private val store: DataStore<Preferences>,
    scope: CoroutineScope,
    private val seal: (ByteArray) -> ByteArray = SecretVault::seal,
    private val open: (ByteArray) -> ByteArray = SecretVault::open,
) : Settings {
    constructor(appContext: Context, scope: CoroutineScope) : this(appContext.settingsDataStore, scope)

    private val _loaded = MutableStateFlow(false)
    private val _loadFailed = MutableStateFlow(false)
    private val _servers = MutableStateFlow<List<Settings.Config>>(emptyList())
    private val _current = MutableStateFlow<Settings.Config?>(null)
    private val _driving = MutableStateFlow<Settings.Config?>(null)
    override val loaded = _loaded.asStateFlow()
    override val loadFailed = _loadFailed.asStateFlow()
    override val servers = _servers.asStateFlow()
    override val current = _current.asStateFlow()
    override val driving = _driving.asStateFlow()

    private val writes = Mutex()
    private var pinnedId: String? = null
    private var editingId: String? = null

    init {
        scope.launch {
            try {
                val prefs = store.edit { migrate(it) }
                val accounts = prefs[serverIds].orEmpty().map { id -> read(prefs, id) }
                publish(prefs, accounts)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                L.w("Settings", "Could not load saved connections", e)
                _loadFailed.value = true
            } finally {
                _loaded.value = true
            }
        }
    }

    private fun read(prefs: Preferences, id: String): Settings.Config {
        val keys = Keys(id)
        val origin = canonicalOrigin(checkNotNull(prefs[keys.origin]), allowHttp = true)
        return Settings.Config(
            id = id,
            pimoteOrigin = origin,
            user = normalizeUserName(prefs[keys.user]),
            label = prefs[keys.label] ?: origin.substringAfter("://"),
            accessClientId = prefs[keys.client]?.takeIf { it.isNotBlank() },
            accessClientSecret = prefs[keys.secret]?.let { blob ->
                try {
                    open(Base64.getDecoder().decode(blob)).decodeToString()
                } catch (e: Exception) {
                    L.w("Settings", "Could not decrypt an Access token", e)
                    null
                }
            },
            signalingOrigin = prefs[keys.signaling]?.let { canonicalOrigin(it) },
            notifications = prefs[keys.notifications] == true,
        )
    }

    @Synchronized
    override fun pin(id: String): Settings.Config? {
        if (pinnedId != null || editingId == id) return null
        val config = servers.value.firstOrNull { it.id == id } ?: return null
        pinnedId = id
        return config
    }

    @Synchronized
    override fun unpin(id: String) {
        if (pinnedId == id) pinnedId = null
    }

    private fun publish(prefs: Preferences, accounts: List<Settings.Config>) {
        _servers.value = accounts
        _current.value = accounts.firstOrNull { it.id == prefs[phoneId] }
        _driving.value = accounts.firstOrNull { it.id == prefs[drivingId] }
    }

    // Serialize the durable write and its in-memory publication. Never hold the admission
    // monitor over I/O: an incoming call can still pin any other server immediately.
    private suspend fun write(
        editing: String? = null,
        change: (MutablePreferences) -> Unit,
    ) {
        loaded.first { it }
        if (loadFailed.value) throw SettingsError("Couldn’t read settings. Reopen Pimote and try again.")
        writes.withLock {
            synchronized(this) {
                if (editing != null && editing == pinnedId) throw SettingsError("Finish the call first.")
                editingId = editing
            }
            try {
                withContext(NonCancellable + Dispatchers.IO) {
                    val before = servers.value.associateBy { it.id }
                    val prefs = store.edit { change(it) }
                    val accounts = prefs[serverIds].orEmpty().map { id ->
                        val existing = before[id]
                        if (existing == null || editing == id) read(prefs, id)
                        else existing.copy(notifications = prefs[Keys(id).notifications] == true)
                    }
                    publish(prefs, accounts)
                }
            } finally {
                synchronized(this) { editingId = null }
            }
        }
    }

    private fun requireServer(id: String) = servers.value.firstOrNull { it.id == id }
        ?: throw SettingsError("This server is no longer saved.")

    override suspend fun save(config: Settings.Config): Settings.Config {
        val account = config.normalized()
        val editing = account.id.ifEmpty { null }
        val id = editing ?: UUID.randomUUID().toString()
        val keys = Keys(id)
        write(editing) { prefs ->
            val old = editing?.let(::requireServer)
            if (old != null && (old.pimoteOrigin != account.pimoteOrigin || old.user != account.user)) {
                throw SettingsError("Add a separate connection to change the server or profile.")
            }
            if (servers.value.any { it.id != id && it.pimoteOrigin == account.pimoteOrigin && it.user == account.user }) {
                throw SettingsError("This server and profile are already saved.")
            }
            if (servers.value.isEmpty()) {
                // An explicit first save supersedes any unusable legacy configuration.
                clearLegacy(prefs)
                prefs[phoneId] = id
                prefs[drivingId] = id
            }
            prefs[serverIds] = prefs[serverIds].orEmpty() + id
            prefs[keys.origin] = account.pimoteOrigin
            prefs[keys.user] = account.user
            prefs[keys.label] = account.label
            if (account.signalingOrigin == null) prefs.remove(keys.signaling)
            else prefs[keys.signaling] = account.signalingOrigin
            if (account.accessClientId == null || account.accessClientSecret == null) {
                prefs.remove(keys.client)
                prefs.remove(keys.secret)
            } else {
                prefs[keys.client] = account.accessClientId
                if (old?.accessClientSecret != account.accessClientSecret) {
                    prefs[keys.secret] = Base64.getEncoder().encodeToString(seal(account.accessClientSecret.encodeToByteArray()))
                }
            }
        }
        return requireServer(id)
    }

    override suspend fun select(id: String): Boolean {
        write { if (id in it[serverIds].orEmpty()) it[phoneId] = id }
        return current.value?.id == id
    }

    override suspend fun selectDriving(id: String) = write { prefs ->
        prefs[drivingId] = requireServer(id).id
    }

    override suspend fun setNotifications(id: String, enabled: Boolean) = write { prefs ->
        val server = requireServer(id)
        if (enabled) canonicalOrigin(server.pimoteOrigin)
        prefs[Keys(id).notifications] = enabled
    }

    override suspend fun remove(id: String) = write(editing = id) { prefs ->
        requireServer(id)
        Keys(id).erase(prefs)
        prefs[serverIds] = prefs[serverIds].orEmpty() - id
        if (prefs[phoneId] == id) prefs.remove(phoneId)
        if (prefs[drivingId] == id) prefs.remove(drivingId)
    }
}
