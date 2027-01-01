package com.pimote.android.ui.call

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import android.content.Intent
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.compose.runtime.mutableStateOf
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import com.pimote.android.ui.theme.PhoneTheme
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.pimote.android.R
import com.pimote.android.app.AppContainer
import com.pimote.android.app.pimoteContainer
import com.pimote.android.call.AudioRoute
import com.pimote.android.call.AudioRouteSnapshot
import com.pimote.android.call.CallState
import com.pimote.android.call.callDisplayName
import com.pimote.android.ui.setup.MenuHeader
import com.pimote.android.ui.setup.Rule
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

class CallViewModel internal constructor(private val container: AppContainer, private val call: com.pimote.android.telephony.CallPresentation) : ViewModel() {
    companion object {
        internal fun factory(container: AppContainer, call: com.pimote.android.telephony.CallPresentation): androidx.lifecycle.ViewModelProvider.Factory =
            viewModelFactory { initializer { CallViewModel(container, call) } }
    }

    val state: StateFlow<CallState> = container.callController.state
    val isMicMuted: StateFlow<Boolean> = container.callController.isMicMuted
    val isHeld: StateFlow<Boolean> = container.callController.isHeld
    val handsFree: Boolean get() = call.handsFree
    val server: String? get() = container.settings.servers.value.find { it.id == call.serverId }?.label
    val audioRoute: StateFlow<AudioRouteSnapshot?> = container.callController.audioRoute
    val isSpeakerphoneOn: StateFlow<Boolean> = container.callController.isSpeakerphoneOn

    val conversationDisplayName: StateFlow<String> = combine(
        container.callController.state,
        call.directory,
    ) { state, directory -> callDisplayName(state, directory) ?: call.displayName }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), call.displayName)

    fun endCall() {
        container.endCall(call.serverId, call.id)
    }

    fun setMicMuted(muted: Boolean) {
        container.muteCall(call.serverId, call.id, muted)
    }

    fun confirmTakeover() {
        container.dialer.confirmTakeover(call.serverId, call.id)
    }

    fun toggleSpeaker() {
        container.dialer.control(call.serverId, call.id) { setSpeakerphone(!isSpeakerphoneOn.value) }
    }
}

@Composable
fun InCallScreen(
    viewModel: CallViewModel,
    onClose: () -> Unit,
) {
    val state by viewModel.state.collectAsState()
    val conversationName by viewModel.conversationDisplayName.collectAsState()
    val muted by viewModel.isMicMuted.collectAsState()
    val held by viewModel.isHeld.collectAsState()
    val route by viewModel.audioRoute.collectAsState()
    val speakerOnState by viewModel.isSpeakerphoneOn.collectAsState()
    CallPanel(
        state, conversationName, viewModel.server, muted, held, viewModel.handsFree,
        systemMuted = route?.isMuted == true,
        speaker = speakerOnState.takeIf { route?.supportedRoutes?.contains(AudioRoute.SPEAKER) == true },
        toggleMute = { viewModel.setMicMuted(!muted) }, toggleSpeaker = viewModel::toggleSpeaker,
        hangUp = viewModel::endCall, close = onClose, confirmTakeover = viewModel::confirmTakeover,
    )
}

@Composable
internal fun CallPanel(
    state: CallState, name: String, server: String?,
    muted: Boolean, held: Boolean, handsFree: Boolean, systemMuted: Boolean, speaker: Boolean?,
    toggleMute: () -> Unit, toggleSpeaker: () -> Unit, hangUp: () -> Unit, close: () -> Unit, confirmTakeover: () -> Unit,
) {
    val colors = PimoteTheme.colors
    val ended = state is CallState.Ended
    val status = when (state) {
        CallState.Idle, is CallState.Dialing -> "Dialing…"
        is CallState.Binding -> if (state.awaitingTakeover) "In a call on another device" else "Connecting…"
        is CallState.Negotiating -> "Connecting…"
        is CallState.Ended -> describeEndReason(state.reason)
        is CallState.Active -> when {
            held -> "On hold"
            systemMuted -> "Muted by the system"
            muted -> "Muted"
            else -> "Connected"
        }
    }
    Surface(color = colors.void, contentColor = colors.ink) {
        Column(Modifier.fillMaxSize().systemBarsPadding()) {
            MenuHeader(if (ended) "Call ended" else "Call")
            Column(
                Modifier.weight(1f).fillMaxWidth().background(colors.sunken)
                    .verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, top = 110.dp, bottom = 36.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Icon(painterResource(if (ended) R.drawable.lu_phone_off else R.drawable.lu_phone_call),
                    null, Modifier.size(50.dp), tint = if (ended) colors.inkSecondary else colors.accent)
                Spacer(Modifier.height(16.dp))
                Text(name, textAlign = TextAlign.Center, style = PimoteTheme.typography.titleLarge,
                    fontSize = 21.sp, letterSpacing = (-0.5).sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.height(6.dp))
                Text(listOfNotNull(server, status).joinToString(" · "), textAlign = TextAlign.Center,
                    color = colors.inkSecondary, style = PimoteTheme.typography.bodyMedium)
                if (state is CallState.Active) {
                    Spacer(Modifier.height(8.dp))
                    ActiveCallDurationLabel(state.startedAt)
                    if (handsFree) Text("Say “Pimote, hang up” to end", Modifier.padding(top = 12.dp),
                        color = colors.inkSecondary, style = PimoteTheme.typography.bodyMedium)
                }
            }
            Rule()
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (ended) {
                    CallAction("Close", R.drawable.lu_x, close)
                } else if (state is CallState.Binding && state.awaitingTakeover && !handsFree) {
                    CallAction("Cancel", R.drawable.lu_x, hangUp)
                    CallAction("Move call here", R.drawable.ic_call_outlined, confirmTakeover)
                } else {
                    CallAction(if (muted) "Unmute" else "Mute", if (muted) R.drawable.lu_mic else R.drawable.lu_mic_off,
                        toggleMute, selected = muted, enabled = !systemMuted)
                    if (speaker != null) CallAction("Speaker", R.drawable.lu_volume_2, toggleSpeaker, selected = speaker)
                    CallAction("End", R.drawable.lu_phone_off, hangUp, destructive = true)
                }
            }
        }
    }
}

@Composable
private fun RowScope.CallAction(
    label: String, icon: Int, invoke: () -> Unit,
    selected: Boolean? = null, enabled: Boolean = true, destructive: Boolean = false,
) {
    val colors = PimoteTheme.colors
    val background = when {
        destructive -> colors.destructive
        selected == true -> colors.surfacePlus
        else -> Color.Transparent
    }
    val ink = when {
        destructive -> colors.onDestructive
        !enabled -> colors.inkDisabled
        else -> colors.ink
    }
    Row(
        Modifier.weight(1f).clip(RoundedCornerShape(10.dp)).background(background)
            .semantics { if (selected != null) toggleableState = ToggleableState(selected) }
            .clickable(enabled, role = Role.Button, onClick = invoke).heightIn(min = 48.dp).padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), null, tint = ink)
        Text(label, style = PimoteTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = ink)
    }
}

@Composable
private fun ActiveCallDurationLabel(startedAt: Long) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(startedAt) {
        while (true) {
            delay(1000)
            now = System.currentTimeMillis()
        }
    }
    Text(formatCallDuration((now - startedAt).coerceAtLeast(0L) / 1000), style = PimoteTheme.typography.mono14, color = PimoteTheme.colors.active)
}

class InCallActivity : ComponentActivity() {
    private var presentation by mutableStateOf<com.pimote.android.telephony.CallPresentation?>(null)

    override fun onCreate(savedInstanceState: android.os.Bundle?) {
        super.onCreate(savedInstanceState)
        showCall(intent)
        setContent {
            presentation?.let { call ->
                val vm = viewModel<CallViewModel>(key = call.id, factory = CallViewModel.factory(pimoteContainer, call))
                PhoneTheme(pimoteContainer, directoryOpen = true, callServerId = call.serverId) {
                    InCallScreen(vm, onClose = { finish() })
                }
            }
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                pimoteContainer.callController.state.collect { state ->
                    if (state is CallState.Ended) {
                        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    } else if (state is CallState.Idle || pimoteContainer.dialer.currentCall?.id != presentation?.id) {
                        finish()
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        showCall(intent)
    }

    private fun showCall(intent: Intent) {
        val call = pimoteContainer.dialer.currentCall
        if (call == null || intent.getStringExtra("callId") != call.id) {
            if (presentation == null) finish()
            return
        }
        setIntent(intent)
        presentation = call
        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
}
