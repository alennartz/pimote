package com.pimote.wear.tile

import android.content.ComponentName
import androidx.compose.ui.graphics.toArgb
import androidx.wear.protolayout.ActionBuilders.launchAction
import androidx.wear.protolayout.DimensionBuilders.dp
import androidx.wear.protolayout.DimensionBuilders.expand
import androidx.wear.protolayout.LayoutElementBuilders.FONT_WEIGHT_MEDIUM
import androidx.wear.protolayout.LayoutElementBuilders.TEXT_OVERFLOW_ELLIPSIZE
import androidx.wear.protolayout.ModifiersBuilders.SEMANTICS_ROLE_BUTTON
import androidx.wear.protolayout.TimelineBuilders.Timeline
import androidx.wear.protolayout.layout.androidImageResource
import androidx.wear.protolayout.layout.basicImage
import androidx.wear.protolayout.layout.basicText
import androidx.wear.protolayout.layout.box
import androidx.wear.protolayout.layout.column
import androidx.wear.protolayout.layout.fontStyle
import androidx.wear.protolayout.layout.imageResource
import androidx.wear.protolayout.layout.row
import androidx.wear.protolayout.layout.spacer
import androidx.wear.protolayout.modifiers.LayoutModifier
import androidx.wear.protolayout.modifiers.background
import androidx.wear.protolayout.modifiers.clickable
import androidx.wear.protolayout.modifiers.clip
import androidx.wear.protolayout.modifiers.contentDescription
import androidx.wear.protolayout.modifiers.padding
import androidx.wear.protolayout.modifiers.semanticsRole
import androidx.wear.protolayout.types.LayoutColor
import androidx.wear.protolayout.types.argb
import androidx.wear.protolayout.types.layoutString
import androidx.wear.tiles.EventBuilders.TileInteractionEvent
import androidx.wear.tiles.RequestBuilders.TileRequest
import androidx.wear.tiles.TileBuilders.Tile
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.ListenableFuture
import com.pimote.wear.MainActivity
import com.pimote.wear.R
import com.pimote.wear.Summary
import com.pimote.wear.WatchPalette
import com.pimote.wear.WearApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.guava.future
import kotlinx.coroutines.withTimeout

class QueueTileService : TileService() {
    private val requests = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onDestroy() {
        requests.cancel()
        super.onDestroy()
    }

    override fun onRecentInteractionEventsAsync(events: List<TileInteractionEvent>): ListenableFuture<Void> {
        val latest = events.maxByOrNull { it.timestamp }
        if (latest?.eventType == TileInteractionEvent.ENTER) {
            getUpdater(this).requestUpdate(QueueTileService::class.java, latest.tileId)
        }
        return super.onRecentInteractionEventsAsync(events)
    }

    override fun onTileRequest(requestParams: TileRequest) = requests.future {
        val summary = try {
            withTimeout(7_000) { (application as WearApp).summary() }
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            return@future render(requestParams, null, "Offline")
        }
        val caption = when {
            summary == null -> "Open Pimote"
            summary.next == null -> "Caught up"
            else -> "Next: ${summary.next}"
        }
        render(requestParams, summary, caption)
    }

    private fun render(request: TileRequest, summary: Summary?, caption: String): Tile {
        val colors = WatchPalette((application as WearApp).cachedTheme())
        val primary = colors.primary.toArgb().argb
        val foreground = colors.onSurface.toArgb().argb
        val muted = colors.onSurfaceVariant.toArgb().argb
        val width = request.deviceConfiguration.screenWidthDp.takeIf { it > 0 } ?: 192
        val icon = request.scope.basicImage(
            imageResource(androidImageResource(R.drawable.ic_pimote)), dp(24f), dp(24f), tintColor = primary,
        )
        val counts = if (summary == null) {
            text(getString(R.string.app_name), 24f, foreground)
        } else {
            row(
                count("Waiting", summary.waiting, primary, muted, width),
                count("Done", summary.done, foreground, muted, width),
            )
        }
        val chip = box(
            text(caption, 14f, colors.onPrimary.toArgb().argb),
            width = dp(width * 0.7f), height = dp(34f),
            modifier = LayoutModifier.background(primary).clip(17f).padding(10f, 0f),
        )
        val description = when (summary) {
            null -> caption
            else -> "${summary.waiting} waiting, ${summary.done} done. $caption"
        }
        val layout = box(
            column(icon, spacer(height = dp(4f)), counts, spacer(height = dp(10f)), chip),
            width = expand(), height = expand(),
            modifier = LayoutModifier.background(colors.scheme.background.toArgb().argb)
                .clickable(launchAction(ComponentName(this, MainActivity::class.java)), "queue")
                .semanticsRole(SEMANTICS_ROLE_BUTTON)
                .contentDescription("${getString(R.string.open_queue)}. $description"),
        )
        return Tile.Builder().setTileTimeline(Timeline.fromLayoutElement(layout)).build()
    }
}

private fun count(label: String, value: Int, color: LayoutColor, muted: LayoutColor, width: Int) = column(
    text(if (value > 99) "99+" else value.toString(), 32f, color),
    text(label, 14f, muted),
    width = dp(width * 0.4f),
)

@androidx.annotation.OptIn(androidx.wear.protolayout.expression.ProtoLayoutExperimental::class)
private fun text(value: String, size: Float, color: LayoutColor) = basicText(
    value.layoutString,
    fontStyle(size, color = color, weight = FONT_WEIGHT_MEDIUM),
    overflow = TEXT_OVERFLOW_ELLIPSIZE,
)
