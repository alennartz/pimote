package com.pimote.android.ui.components

import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.pimote.android.net.WsState
import com.pimote.android.ui.theme.PimoteTheme

@Composable
internal fun StatusPill(state: WsState, modifier: Modifier = Modifier) {
    val label = when (state) {
        WsState.Connected -> return
        WsState.Connecting -> "Connecting…"
        is WsState.Reconnecting -> "Reconnecting · attempt ${state.attempt}"
        is WsState.Failed -> "Couldn’t connect: ${cleanStatusReason(state.reason)}"
        WsState.Disconnected -> "Disconnected"
    }
    val colors = PimoteTheme.colors
    Surface(modifier, shape = RoundedCornerShape(12.dp), color = colors.surface) {
        Text(
            label, Modifier.padding(12.dp),
            style = PimoteTheme.typography.bodyMedium,
            color = if (state is WsState.Failed) colors.danger else colors.cardInk,
        )
    }
}
