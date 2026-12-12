package com.pimote.android.shortcuts

import android.content.Intent
import android.os.Bundle
import androidx.car.app.connection.CarConnection
import com.pimote.android.car.driveLauncher
import com.pimote.android.car.missingCallPermission
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import com.pimote.android.app.pimoteContainer
import com.pimote.android.car.CarTarget
import com.pimote.android.car.VoiceDirectory
import com.pimote.android.net.WsState
import com.pimote.android.session.CallDirectory
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Keep the activity alive while a cold process loads its own profile and call directory. */
class CallByNameActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val drive = intent.component == driveLauncher() && intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)
        val shortcut = intent.action == Intent.ACTION_VIEW && intent.hasExtra("participantName")
        if (savedInstanceState != null || (!drive && !shortcut)) {
            finish()
            return
        }
        val name = if (drive) "" else intent.getStringExtra("participantName")?.trim().orEmpty()
        lifecycleScope.launch {
            val container = pimoteContainer
            if (drive) {
                val connection = withTimeoutOrNull(3_000) { container.carConnection.first { it != null } }
                if (connection != CarConnection.CONNECTION_TYPE_PROJECTION) {
                    Toast.makeText(this@CallByNameActivity, "Connect Android Auto to use Pimote Drive", Toast.LENGTH_SHORT).show()
                    finish()
                    return@launch
                }
            }
            val book = withTimeoutOrNull(12_000) {
                combine(container.wsClient.state, container.sessionRepository.directory) { connection, directory ->
                    directory.takeIf {
                        connection == WsState.Connected && it.profileLoaded && it.voiceSupported != null &&
                            (it.workspacesLoaded || it.workspaceLoadFailed) && it.openSessions.none { session -> session.loading }
                    }
                }.first { it != null }
            }
            val target = book?.takeIf { it.voiceSupported == true }?.voiceTarget(name)
            val error = when {
                drive && container.carConnection.value != CarConnection.CONNECTION_TYPE_PROJECTION -> "Car disconnected"
                drive && missingCallPermission() != null -> "Allow microphone and nearby devices in Pimote"
                book == null -> "Couldn’t connect to Pimote"
                book.voiceSupported != true -> "Voice mode is off"
                target == null -> "Choose a session or workspace in Pimote"
                target.busy -> "This session is working. Open Pimote to interrupt it."
                !container.dialer.placeCall(target.uri) -> "Couldn’t start the call"
                else -> null
            }
            if (error != null) Toast.makeText(this@CallByNameActivity, error, Toast.LENGTH_SHORT).show()
            finish()
        }
    }
}

internal fun CallDirectory.voiceTarget(name: String): CarTarget? {
    val fallback = name.isBlank() || name == ShortcutsSync.FALLBACK_PARAMETER ||
        ShortcutsSync.FALLBACK_SYNONYMS.any { it.equals(name, ignoreCase = true) }
    val contacts = VoiceDirectory(this)
    fun match(words: String) = contacts.choices(words, workspaces = false, limit = 1).direct
    if (fallback) return match("resume") ?: match("call manager")
    return match(name) ?: match("new in $name")
}
