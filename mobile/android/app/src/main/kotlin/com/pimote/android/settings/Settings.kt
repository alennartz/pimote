package com.pimote.android.settings

import com.pimote.android.protocol.DEFAULT_USER
import kotlinx.coroutines.flow.StateFlow

/** Server address, profile name, and optional network credentials for this device. */
interface Settings {
    /**
     * Persisted app config.
     *
     * [accessClientId] / [accessClientSecret] are an optional Cloudflare
     * Access service-token pair. When both are non-null/non-blank, every
     * outbound HTTP/WS request adds `CF-Access-Client-Id` and
     * `CF-Access-Client-Secret` headers (see `AccessAuthInterceptor`),
     * letting the app reach a Zero Trust–protected origin without WARP.
     * Empty values preserve the legacy network-layer-auth posture.
     *
     * The secret is encrypted at rest via `SecretVault` (AndroidKeyStore-
     * backed AES/GCM) before being written to DataStore. In-memory it is
     * a plain [String] because OkHttp needs it that way at request time.
     */
    data class Config(
        val pimoteOrigin: String,
        val accessClientId: String? = null,
        val accessClientSecret: String? = null,
        val user: String = DEFAULT_USER,
    )

    /** False while the initial read is in progress, even for a configured device. */
    val loaded: StateFlow<Boolean>

    /** Current config; null until [set] has been called at least once. */
    val current: StateFlow<Config?>

    /** Persist a new config and update [current]. */
    suspend fun set(config: Config)

    /** Erase persisted config and reset [current] to null. */
    suspend fun clear()
}
