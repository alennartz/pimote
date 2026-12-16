package com.pimote.wear

import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnState
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.EdgeButtonSize
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.onehandedgesture.*
import kotlinx.coroutines.launch

internal class PrimaryAction(
    val label: String,
    val voice: Boolean = false,
    val enabled: Boolean = true,
    val gesture: Boolean = true,
    val run: () -> Unit,
)

@Composable
internal fun ActionButton(action: PrimaryAction, scroll: TransformingLazyColumnState? = null) {
    val enabled = action.enabled && !LocalBusy.current
    val scope = rememberCoroutineScope()
    val presses = remember { MutableInteractionSource() }
    val hint = remember { OneHandedGestureClickIndicatorState() }
    val config = rememberOneHandedGestureConfiguration(
        OneHandedGestureAction.Primary,
        gestureId = if (action.voice) "reply" else action.label,
        priority = OneHandedGesturePriority.Clickable,
    )
    // Inline replies move with the message. Scaffold actions only expand at the end of a list.
    val visible = remember { mutableStateOf(false) }
    val button = if (scroll == null) {
        Modifier.requiredWidth(LocalConfiguration.current.screenWidthDp.dp)
            .onVisibilityChanged(minFractionVisible = 0.75f) { visible.value = it }
    } else Modifier.scrollable(scroll, Orientation.Vertical, reverseDirection = true)
    val active = enabled && action.gesture && (if (scroll == null) visible.value else !scroll.canScrollForward)
    EdgeButton(
        onClick = action.run,
        enabled = enabled,
        buttonSize = EdgeButtonSize.Small,
        interactionSource = presses,
        modifier = if (!active) button else button.oneHandedGesture(
            gestureConfiguration = config,
            onGestureLabel = action.label,
            interactionSource = presses,
            onGestureAvailable = { scope.launch { hint.showIndicator() } },
            onGesture = { action.run() },
        ),
    ) {
        OneHandedGestureClickIndicator(config, hint) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                if (action.voice) Icon(painterResource(R.drawable.ic_mic), null, Modifier.size(21.dp))
                Text(action.label)
            }
        }
    }
}
