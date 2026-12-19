package com.pimote.android.ui.call

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import android.content.Intent
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.compose.runtime.mutableStateOf
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.foundation.layout.systemBarsPadding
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
import com.pimote.android.R
import com.pimote.android.app.AppContainer
import com.pimote.android.app.pimoteContainer
import com.pimote.android.call.AudioRoute
import com.pimote.android.call.AudioRouteSnapshot
import com.pimote.android.call.CallState
import com.pimote.android.call.callDisplayName
import com.pimote.android.ui.components.AvatarRing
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
            object : androidx.lifecycle.ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : ViewModel> create(modelClass: Class<T>): T = CallViewModel(container, call) as T
            }
    }

    val state: StateFlow<CallState> = container.callController.state
    val isMicMuted: StateFlow<Boolean> = container.callController.isMicMuted
    val isHeld: StateFlow<Boolean> = container.callController.isHeld
    val handsFree: Boolean get() = call.handsFree
    val audioRoute: StateFlow<AudioRouteSnapshot?> = container.callController.audioRoute
    val isSpeakerphoneOn: StateFlow<Boolean> = container.callController.isSpeakerphoneOn

    val sessionDisplayName: StateFlow<String?> = combine(
        container.callController.state,
        call.directory,
        ::callDisplayName,
    ).stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), null)

    fun endCall() {
        container.endCall(call.serverId, call.id)
    }

    fun setMicMuted(muted: Boolean) {
        container.muteCall(call.serverId, call.id, muted)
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
    val sessionName by viewModel.sessionDisplayName.collectAsState()
    val muted by viewModel.isMicMuted.collectAsState()
    val held by viewModel.isHeld.collectAsState()
    val route by viewModel.audioRoute.collectAsState()
    val speakerOnState by viewModel.isSpeakerphoneOn.collectAsState()
    val isEnded = state is CallState.Ended

    val avatarRingState = deriveAvatarRingState(state)
    val monogram = sessionName?.firstOrNull()?.uppercaseChar()?.toString() ?: "P"
    val colors = PimoteTheme.colors
    val spacing = PimoteTheme.spacing
    val typography = PimoteTheme.typography

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.void)
            .systemBarsPadding(),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Header zone
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = spacing.xl, bottom = spacing.m),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            if (isEnded) {
                IconButton(onClick = onClose) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Close",
                        tint = colors.ink,
                    )
                }
            }
            Text(
                text = sessionName ?: "Pimote",
                style = typography.titleLarge,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = when {
                    isEnded -> "Call ended"
                    held -> "On hold"
                    route?.isMuted == true -> "Muted by the system"
                    viewModel.handsFree && state is CallState.Active -> "Say “Pimote, hang up” to end"
                    else -> "Voice call"
                },
                style = typography.bodyMedium,
                color = colors.inkSecondary,
            )
        }

        // Avatar zone (vertically centered, takes remaining space)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            contentAlignment = Alignment.Center,
        ) {
            AvatarRing(
                monogram = monogram,
                state = avatarRingState,
                isMuted = muted,
                activeDurationLabel = { ActiveCallDurationLabel() },
            )
        }

        // Action zone
        Surface(
            color = colors.surface,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = spacing.l, bottom = spacing.xxl),
        ) {
            if (isEnded) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = spacing.l),
                    contentAlignment = Alignment.Center,
                ) {
                    com.pimote.android.ui.components.PimoteButton(
                        label = "Close",
                        onClick = onClose,
                        variant = com.pimote.android.ui.components.PimoteButtonVariant.Secondary,
                    )
                }
            } else {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = spacing.l),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    // Speaker button — 64dp circular. Shown only when the framework
                    // reports SPEAKER in the supported route set (i.e. always on a
                    // phone, but may be absent on tablets / when a wired or BT
                    // headset has captured the route).
                    val speakerSupported = route?.supportedRoutes?.contains(AudioRoute.SPEAKER) == true
                    val speakerOn = speakerOnState
                    if (speakerSupported) {
                        Box(
                            modifier = Modifier
                                .size(64.dp)
                                .clip(CircleShape)
                                .background(if (speakerOn) colors.primary else colors.surfacePlus)
                                .clickable { viewModel.toggleSpeaker() },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_volume_up),
                                contentDescription = if (speakerOn) "Disable speakerphone" else "Enable speakerphone",
                                tint = if (speakerOn) colors.onPrimary else colors.cardInk,
                                modifier = Modifier.size(28.dp),
                            )
                        }
                        Spacer(Modifier.width(spacing.l))
                    }
                    // Mute button — 64dp circular
                    Box(
                        modifier = Modifier
                            .size(64.dp)
                            .clip(CircleShape)
                            .background(if (muted) colors.warning else colors.surfacePlus)
                            .clickable(enabled = route?.isMuted != true) { viewModel.setMicMuted(!muted) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            painter = painterResource(
                                if (muted) R.drawable.ic_mic_off else R.drawable.ic_mic_outlined,
                            ),
                            contentDescription = if (muted) "Unmute" else "Mute",
                            tint = if (muted) colors.onWarning else colors.cardInk,
                            modifier = Modifier.size(28.dp),
                        )
                    }
                    Spacer(Modifier.width(spacing.l))
                    // Hang up button — 72dp circular
                    Box(
                        modifier = Modifier
                            .size(72.dp)
                            .clip(CircleShape)
                            .background(colors.destructive)
                            .clickable(enabled = !isEnded) { viewModel.endCall() },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_call_end),
                            contentDescription = "Hang up",
                            tint = colors.onDestructive,
                            modifier = Modifier.size(32.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ActiveCallDurationLabel() {
    var durationSeconds by remember { mutableLongStateOf(0L) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1000)
            durationSeconds++
        }
    }
    Text(
        text = formatCallDuration(durationSeconds),
        style = PimoteTheme.typography.mono14,
        color = PimoteTheme.colors.active,
        textAlign = TextAlign.Center,
    )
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
