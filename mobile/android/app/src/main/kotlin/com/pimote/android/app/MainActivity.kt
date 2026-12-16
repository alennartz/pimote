package com.pimote.android.app

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.CallState
import com.pimote.android.car.DriveSheet
import com.pimote.android.car.driveLauncher
import com.pimote.android.host.HostedClient
import com.pimote.android.settings.Settings
import com.pimote.android.ui.call.InCallActivity
import com.pimote.android.ui.contacts.ContactsScreen
import com.pimote.android.ui.setup.ServerPicker
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import org.json.JSONObject

private data class Confirmation(val title: String, val detail: String, val button: String, val complete: (Boolean) -> Unit)

class MainActivity : ComponentActivity() {
    private val app get() = pimoteContainer
    private val settings get() = app.settings
    private var picker by mutableStateOf(false)
    private var contacts by mutableStateOf(false)
    private var drive by mutableStateOf(false)
    private var confirmation by mutableStateOf<Confirmation?>(null)
    private var page: HostedPage? = null
    private var pendingTap: JSONObject? = null
    private var pendingImages = emptyList<Uri>()
    private var coldDrive by mutableStateOf(false)
    private var callStart: Long? = null
    private var permissionResult: ((Boolean) -> Unit)? = null
    private val callPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        val deliver = permissionResult
        permissionResult = null
        deliver?.invoke(grants.values.all { it })
    }
    private val alertPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { app.nativePush.refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        coldDrive = savedInstanceState?.getBoolean("coldDrive") ?: intent.opensDrive()
        drive = savedInstanceState?.getBoolean("drive") ?: coldDrive
        picker = savedInstanceState?.getBoolean("picker") == true
        if (savedInstanceState == null) {
            receiveIntent(intent)
        } else {
            pendingTap = savedInstanceState.getString("tap")?.let(::JSONObject)
            pendingImages = savedInstanceState.getStringArrayList("images")?.map(Uri::parse).orEmpty()
        }

        lifecycleScope.launch {
            val controller = app.callController
            combine(controller.state, controller.isMicMuted, controller.audioRoute) { state, _, _ -> state }
                .collect { state ->
                    if (state is CallState.Active) callStart = callStart ?: System.currentTimeMillis()
                    else callStart = null
                    val error = if (state is CallState.Ended) when (state.reason) {
                        CallEndReason.IN_USE -> "This session is already in a call."
                        CallEndReason.SESSION_GONE -> "This session is no longer available."
                        CallEndReason.BIND_FAILED, CallEndReason.PEER_FAILED -> "Couldn’t connect the voice call."
                        else -> null
                    } else null
                    page?.let { target -> sendCall(target, error.takeIf { (state as? CallState.Ended)?.serverId == target.serverId }) }
                }
        }
        setContent { PimoteTheme { Phone() } }
    }

    override fun onResume() {
        super.onResume()
        app.nativePush.refresh()
        app.tray.foreground = { id, payload -> visible() && page?.showPush(id, payload) == true }
    }

    override fun onPause() {
        app.tray.foreground = null
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("coldDrive", coldDrive)
        outState.putBoolean("drive", drive)
        outState.putBoolean("picker", picker)
        pendingTap?.let { outState.putString("tap", it.toString()) }
        outState.putStringArrayList("images", ArrayList(pendingImages.map(Uri::toString)))
        super.onSaveInstanceState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receiveIntent(intent)
    }

    private fun visible() = !picker && !contacts && !drive && confirmation == null && hasWindowFocus()
    private fun Intent.opensDrive() = component == driveLauncher() && action == Intent.ACTION_MAIN && hasCategory(Intent.CATEGORY_LAUNCHER)

    private fun receiveIntent(intent: Intent) {
        if (intent.opensDrive()) {
            drive = true
            return
        }
        lifecycleScope.launch {
            settings.loaded.first { it }
            val tap = app.tray.consume(intent)
            if (tap != null) {
                val config = settings.servers.value.find { it.id == tap.optString("serverId") && it.notifications }
                if (config == null) notice("This notification is no longer available.") else open(config, tap)
            } else if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
                pendingImages = intent.sharedImages()
                if (pendingImages.isEmpty()) notice("Share up to eight images at a time.")
                else if (!picker && !contacts && !drive) page?.let(::deliver)
            }
        }
    }

    private fun open(config: Settings.Config, tap: JSONObject? = null) {
        val switching = settings.current.value?.id != config.id
        if (switching && page?.dirty == true) {
            confirmation = Confirmation("Switch to ${config.label}?", "Unsaved edits and attachments may be lost when you leave this server.", "Switch") {
                if (it) select(config, tap)
            }
        } else select(config, tap)
    }

    private fun select(config: Settings.Config, tap: JSONObject?) {
        lifecycleScope.launch {
            val selected = try {
                settings.select(config.id)
            } catch (_: java.io.IOException) {
                false
            }
            if (!selected) {
                notice("Server not available.")
                return@launch
            }
            picker = false
            contacts = false
            drive = false
            coldDrive = false
            pendingTap = tap
            page?.takeIf { it.serverId == config.id }?.let(::deliver)
        }
    }

    private fun deliver(target: HostedPage) {
        if (target !== page || settings.current.value?.id != target.serverId) return
        pendingTap?.let { if (target.navigate(it)) pendingTap = null }
        if (pendingImages.isEmpty() || confirmation != null || !target.canSend) return
        val config = settings.current.value ?: return
        val images = pendingImages
        val count = if (images.size == 1) "one image" else "${images.size} images"
        confirmation = Confirmation("Share with ${config.label}?", "Add $count to the composer for ${config.user} on ${config.pimoteOrigin}.", "Add") { accepted ->
            pendingImages = emptyList()
            if (accepted) lifecycleScope.launch {
                try {
                    val share = contentResolver.readShare(images)
                    if (target !== page || !target.send(share)) notice("Page changed. Please share again.")
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    notice("Can’t read images. Use JPEG, PNG, WebP or GIF up to 3 MB each, 6 MB total.")
                }
            }
        }
    }

    private fun sendCall(target: HostedPage, error: String? = null) {
        val controller = app.callController
        val call = app.dialer.currentCall
        target.sendCall(controller.state.value, call?.serverId, call?.id,
            controller.isMicMuted.value || controller.audioRoute.value?.isMuted == true, callStart, error)
    }

    private fun message(target: HostedPage, msg: JSONObject) {
        val config = settings.current.value ?: return
        if (page !== target || target.serverId != config.id) return
        val type = msg.optString("type")
        if (type == "ready") {
            if (target.handshake(msg.optInt("version"))) {
                sendCall(target)
                deliver(target)
            }
            return
        }
        if (!target.canSend) return
        val callId = msg.optString("callId")
        when (type) {
            "focus" -> target.focus(msg)
            "notificationState" -> msg.optJSONObject("state")?.let {
                if (config.notifications && it.optString("user") == config.user) app.tray.reconcile(config, it)
            }
            "servers" -> if (visible()) picker = true
            "callStart" -> confirmCall(target, config, msg.optString("sessionId"))
            "callShow" -> if (visible() && app.callServerId == config.id && app.dialer.currentCall?.id == callId) {
                startActivity(Intent(this, InCallActivity::class.java).putExtra("callId", callId))
            }
            "callMute" -> if (visible() && msg.opt("muted") is Boolean) app.muteCall(config.id, callId, msg.getBoolean("muted"))
            "callEnd" -> if (visible()) app.endCall(config.id, callId)
        }
    }

    private fun confirmCall(target: HostedPage, config: Settings.Config, id: String) {
        if (!visible() || id.isBlank() || id.length > 512) return sendCall(target, "Call unavailable.")
        confirmation = Confirmation("Start voice call?", "Use your microphone with ${config.label} (${config.pimoteOrigin}) as ${config.user}.", "Call") { accepted ->
            if (!accepted) sendCall(target)
            else withCallPermissions { granted ->
                if (!granted) sendCall(target, "Allow Microphone and Nearby devices to call.")
                else if (page === target && settings.current.value == config && target.canSend) lifecycleScope.launch {
                    val placed = try {
                        app.placeHostedCall(config, id)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        false
                    }
                    sendCall(target, if (placed) null else "Couldn’t start the call.")
                }
            }
        }
    }

    private fun withCallPermissions(done: (Boolean) -> Unit) {
        val missing = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 31) add(Manifest.permission.BLUETOOTH_CONNECT)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) done(true)
        else if (permissionResult != null) done(false)
        else {
            permissionResult = done
            callPermissions.launch(missing.toTypedArray())
        }
    }

    private fun browser(config: Settings.Config) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(config.pimoteOrigin)).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            notice("No browser available.")
        }
    }

    private fun notice(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    @Composable
    private fun Phone() {
        val config by settings.current.collectAsState()
        val loaded by settings.loaded.collectAsState()
        val status by app.nativePush.status.collectAsState()
        val web = config?.takeIf { it.pimoteOrigin.startsWith("https://") && !coldDrive }
        Surface(Modifier.fillMaxSize()) {
            Box(Modifier.systemBarsPadding().imePadding()) {
                if (web != null) key(web.id) {
                    val target = remember { HostedPage(web.id) }
                    DisposableEffect(target) {
                        page = target
                        onDispose { if (page === target) page = null }
                    }
                    HostedClient(web, onMessage = { message(target, it) }, onSender = target::attach, onServers = { picker = true })
                }
                if (contacts) {
                    Surface(Modifier.fillMaxSize()) {
                        ContactsScreen(app, onOpenDrive = { drive = true }, onEditSettings = { contacts = false; picker = true })
                    }
                    BackHandler { contacts = false; picker = true }
                } else if (loaded && (picker || web == null) && !coldDrive) {
                    val close: (() -> Unit)? = if (web == null) null else ({ picker = false; page?.let(::deliver) })
                    Surface(Modifier.fillMaxSize()) {
                        ServerPicker(settings = settings, onOpen = { open(it) }, onDrive = { withCallPermissions { drive = true } },
                            onCalls = { withCallPermissions { contacts = true } }, onBrowser = ::browser, onClose = close,
                            notificationStatus = { status[it.id].orEmpty() }, blockedId = app.callServerId,
                            onRequestNotifications = {
                                if (Build.VERSION.SDK_INT >= 33) alertPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                                else app.nativePush.refresh()
                            })
                    }
                }
                if (drive) DriveSheet(app, onClose = { drive = false; if (coldDrive) finish() })
                confirmation?.let { prompt ->
                    fun choose(accepted: Boolean) { confirmation = null; prompt.complete(accepted) }
                    AlertDialog(onDismissRequest = { choose(false) }, title = { Text(prompt.title) }, text = { Text(prompt.detail) },
                        confirmButton = { TextButton(onClick = { choose(true) }) { Text(prompt.button) } },
                        dismissButton = { TextButton(onClick = { choose(false) }) { Text("Cancel") } })
                }
            }
        }
    }
}
