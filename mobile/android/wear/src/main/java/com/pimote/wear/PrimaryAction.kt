package com.pimote.wear

import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
internal fun ActionButton(action: PrimaryAction, scroll: TransformingLazyColumnState, modifier: Modifier = Modifier) {
    val enabled = action.enabled && !LocalBusy.current
    val scope = rememberCoroutineScope()
    val presses = remember { MutableInteractionSource() }
    val hint = remember { OneHandedGestureClickIndicatorState() }
    val config = rememberOneHandedGestureConfiguration(
        OneHandedGestureAction.Primary,
        gestureId = if (action.voice) "reply" else action.label,
        priority = OneHandedGesturePriority.Clickable,
    )
    // A collapsed scaffold edge is still composed. Never bind a gesture to an invisible action.
    val active = enabled && action.gesture && (action.voice || !scroll.canScrollForward)
    val button = modifier.scrollable(scroll, Orientation.Vertical, reverseDirection = true)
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
