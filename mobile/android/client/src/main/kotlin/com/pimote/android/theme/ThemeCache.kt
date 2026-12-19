package com.pimote.android.theme

import android.content.Context
import android.content.SharedPreferences
import com.pimote.android.protocol.normalizeUserName
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.conflate

class ThemeCache(context: Context) {
    private val prefs = context.getSharedPreferences("pimote-ui-themes", Context.MODE_PRIVATE)

    private fun key(origin: String, user: String) = "${origin.trimEnd('/')}|${normalizeUserName(user)}"

    fun read(origin: String, user: String): UiTheme? =
        prefs.getString(key(origin, user), null)?.let(::parseTheme)

    fun save(origin: String, user: String, theme: UiTheme) {
        prefs.edit().putString(key(origin, user), theme.toJson().toString()).apply()
    }

    fun observe(origin: String, user: String) = callbackFlow {
        val key = key(origin, user)
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, changed ->
            if (changed == key) trySend(read(origin, user))
        }
        prefs.registerOnSharedPreferenceChangeListener(listener)
        trySend(read(origin, user))
        awaitClose { prefs.unregisterOnSharedPreferenceChangeListener(listener) }
    }.conflate()
}
