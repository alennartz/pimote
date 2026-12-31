package com.pimote.android.shortcuts

import android.app.AlertDialog
import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import com.pimote.android.app.pimoteContainer
import com.pimote.android.car.CarTarget
import com.pimote.android.car.VoiceDirectory
import com.pimote.android.net.WsState
import com.pimote.android.conversation.CallDirectory
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Keep the activity alive while a cold process loads its own profile and call directory. */
class CallByNameActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val spoken = intent.hasExtra("spokenName")
        val id = intent.getStringExtra("serverId")
        val uri = intent.getStringExtra("pimoteUri")
        val name = intent.getStringExtra(if (spoken) "spokenName" else "participantName")?.trim()
        if (savedInstanceState != null || intent.action != Intent.ACTION_VIEW || name == null ||
            (!spoken && id == null)
        ) {
            finish()
            return
        }
        lifecycleScope.launch {
            val container = pimoteContainer
            val settings = container.settings
            settings.loaded.first { it }
            val config = settings.current.value
            if (config == null || (id != null && config.id != id)) {
                toast(if (config == null) "Choose a server in Pimote" else "This shortcut is for another Pimote profile")
                finish()
                return@launch
            }
            val signedIn = container.access.signedIn
            if (config.oauth) withTimeoutOrNull(12_000) { signedIn.first { config.id in it } }
            fun blocker() = when {
                settings.current.value != config -> "Pimote profile changed"
                !config.hasRequiredGrant(signedIn.value) -> "Sign in to Pimote on your phone"
                else -> null
            }
            blocker()?.let {
                toast(it)
                finish()
                return@launch
            }
            container.account(config).use { source ->
                val book = withTimeoutOrNull(12_000) {
                    combine(source.ws.state, source.repository.directory) { connection, directory ->
                        directory.takeIf {
                            connection == WsState.Connected && it.profileLoaded && it.voiceSupported != null &&
                                (it.workspacesLoaded || it.workspaceLoadFailed) && it.openConversations.none { conversation -> conversation.loading }
                        }
                    }.first { it != null || blocker() != null }
                }
                fun resolve(directory: CallDirectory) = if (spoken || uri == null) directory.assistantTarget(name)
                    else VoiceDirectory(directory).find(uri)
                val target = book?.let(::resolve)
                val blocked = blocker()
                when {
                    blocked != null -> toast(blocked)
                    book == null -> toast("Couldn’t connect to Pimote")
                    book.voiceSupported != true -> toast("Voice mode is off")
                    target == null || target.loading -> toast("Choose a conversation or workspace in Pimote")
                    target.busy -> toast("This conversation is working. Open Pimote to interrupt it.")
                    confirm(config.label, target.title) -> {
                        val placed = container.dialer.placeCall(source.calls, target.uri) {
                            source.ws.state.value == WsState.Connected && blocker() == null &&
                                resolve(source.repository.directory.value)?.let { it.uri == target.uri && !it.busy && !it.loading } == true
                        }
                        if (!placed) toast(blocker() ?: "Couldn’t start the call")
                    }
                }
            }
            finish()
        }
    }

    private suspend fun confirm(server: String, destination: String): Boolean {
        val answer = CompletableDeferred<Boolean>()
        val dialog = AlertDialog.Builder(this)
            .setTitle("Call $destination?")
            .setMessage(server)
            .setPositiveButton("Call") { _, _ -> answer.complete(true) }
            .setNegativeButton("Cancel") { _, _ -> answer.complete(false) }
            .setOnCancelListener { answer.complete(false) }
            .show()
        return try { withTimeoutOrNull(60_000) { answer.await() } == true } finally { dialog.dismiss() }
    }

    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
}

internal fun CallDirectory.assistantTarget(name: String): CarTarget? {
    val fallback = name.isBlank() || name == ShortcutsSync.FALLBACK_PARAMETER ||
        ShortcutsSync.FALLBACK_SYNONYMS.any { it.equals(name, ignoreCase = true) }
    val contacts = VoiceDirectory(this)
    fun match(words: String) = contacts.choices(words, workspaces = false, limit = 1).direct
    if (fallback) return match("resume")
    return match(name) ?: match("new in $name")
}
