package com.pimote.android.auth

import android.content.Context
import java.security.GeneralSecurityException
import java.util.Base64
import org.json.JSONObject

internal interface GrantStore {
    val connectionId: String
    fun read(): JSONObject?
    fun write(grant: JSONObject?)
}

internal class EncryptedGrantStore(context: Context, override val connectionId: String) : GrantStore {
    companion object {
        private const val PREFIX = "grant."

        fun savedIds(context: Context): Set<String> = context.getSharedPreferences("oauth", Context.MODE_PRIVATE)
            .all.keys.filter { it.startsWith(PREFIX) }.map { it.removePrefix(PREFIX) }.toSet()
    }

    private val key = PREFIX + connectionId
    private val preferences by lazy { context.getSharedPreferences("oauth", Context.MODE_PRIVATE) }

    override fun read(): JSONObject? {
        val encoded = preferences.getString(key, null) ?: return null
        val bytes = try {
            SecretVault.open(Base64.getDecoder().decode(encoded))
        } catch (_: GeneralSecurityException) {
            // A lost Keystore key makes this grant unrecoverable. Allow a fresh sign-in.
            return null
        } catch (_: IllegalArgumentException) {
            return null
        }
        return JSONObject(bytes.decodeToString()).takeIf { it.optString("connection_id") == connectionId }
    }

    override fun write(grant: JSONObject?) {
        val encoded = grant?.let {
            val bound = it.put("connection_id", connectionId)
            Base64.getEncoder().encodeToString(SecretVault.seal(bound.toString().encodeToByteArray()))
        }
        val previous = preferences.getString(key, null)
        if (!preferences.edit().putString(key, encoded).commit()) {
            // SharedPreferences mutates its in-memory map even when the disk commit fails.
            preferences.edit().putString(key, previous).apply()
            error("Could not save sign-in.")
        }
    }
}
