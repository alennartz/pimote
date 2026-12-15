package com.pimote.wear.auth

import android.content.Context
import com.pimote.android.auth.SecretVault
import java.security.GeneralSecurityException
import java.util.Base64
import org.json.JSONObject

internal interface GrantStore {
    fun read(): JSONObject?
    fun write(grant: JSONObject?)
}

internal class EncryptedGrantStore(context: Context) : GrantStore {
    private val preferences by lazy { context.getSharedPreferences("oauth", Context.MODE_PRIVATE) }

    override fun read(): JSONObject? {
        val encoded = preferences.getString("grant", null) ?: return null
        val bytes = try {
            SecretVault.open(Base64.getDecoder().decode(encoded))
        } catch (_: GeneralSecurityException) {
            // A lost Keystore key makes this grant unrecoverable. Allow a fresh sign-in.
            return null
        } catch (_: IllegalArgumentException) {
            return null
        }
        return JSONObject(bytes.decodeToString())
    }

    override fun write(grant: JSONObject?) {
        val encoded = grant?.let {
            Base64.getEncoder().encodeToString(SecretVault.seal(it.toString().encodeToByteArray()))
        }
        check(preferences.edit().putString("grant", encoded).commit())
    }
}
