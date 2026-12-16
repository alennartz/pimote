package com.pimote.wear

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text
import java.util.Locale
import kotlin.math.roundToInt

private val warning = Color(0xFFFFCB75)
private val costColors = listOf(Color(0xFF91E990), WatchColors.onSurface, WatchColors.primary, warning, WatchColors.error)

@Composable
internal fun SessionDetailsScreen(session: Item, back: () -> Unit) {
    BackHandler(onBack = back)
    val details = session.details
    WatchList(primary = PrimaryAction("Back", run = back)) {
        heading(session.workspace, details.primary)
        item {
            Row(
                Modifier.padding(horizontal = 6.dp).semantics(mergeDescendants = true) {},
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_branch), "Git branch", tint = WatchColors.primary)
                Text(
                    details.gitBranch ?: when (details.gitScope) {
                        "detached" -> "Detached HEAD"
                        "hub" -> "Hub"
                        "none" -> "Not a Git repo"
                        else -> "Unavailable"
                    },
                    style = MaterialTheme.typography.bodySmall, color = WatchColors.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
            }
        }
        item {
            Column(
                Modifier.fillMaxWidth().background(WatchColors.surfaceContainer, RoundedCornerShape(20.dp))
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                val cost = details.costUsd
                Text("Total cost", style = MaterialTheme.typography.labelSmall, color = WatchColors.onSurfaceVariant)
                Text(
                    cost?.let(::price) ?: "—", style = MaterialTheme.typography.numeralSmall,
                    color = if (cost == null) WatchColors.onSurfaceVariant else costColors[details.costBands.count { cost >= it }],
                )
                ContextMeter(details)
            }
        }
    }
}

@Composable
private fun ContextMeter(details: SessionDetails) {
    val percent = details.contextPercent
    val color = when {
        percent == null -> WatchColors.onSurfaceVariant
        percent > 90 -> WatchColors.error
        percent > 70 -> warning
        else -> WatchColors.primary
    }
    val usage = percent?.let { "${it.roundToInt()}%" } ?: "—"
    val window = details.contextWindow?.let {
        when {
            it % 1_000_000 == 0 -> "${it / 1_000_000}M"
            it >= 1_000 -> "${(it / 1_000.0).roundToInt()}k"
            else -> it.toString()
        }
    }
    val label = if (window == null) "Context  $usage" else "Context  $usage of $window"
    Text(label, style = MaterialTheme.typography.labelSmall, color = color, textAlign = TextAlign.Center)
    if (percent != null) {
        val shape = RoundedCornerShape(50)
        Box(Modifier.fillMaxWidth().height(5.dp).background(color.copy(alpha = 0.18f), shape)) {
            Box(Modifier.fillMaxHeight().fillMaxWidth((percent / 100).toFloat().coerceIn(0f, 1f)).background(color, shape))
        }
    }
}

private fun price(usd: Double) = when {
    usd >= 0.1 -> String.format(Locale.US, "$%.2f", usd)
    usd > 0 && usd < 0.0001 -> "<0.01¢"
    else -> String.format(Locale.US, "%.2f¢", usd * 100)
}
