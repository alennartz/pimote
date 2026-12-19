package com.pimote.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.unit.dp
import com.pimote.android.ui.theme.PimoteTheme

/** Keep each row lazy, with one continuous border around the entire group. */
@Composable
internal fun InsetRow(index: Int, count: Int, content: @Composable () -> Unit) {
    val first = index == 0
    val last = index == count - 1
    val top = if (first) 14.dp else 0.dp
    val bottom = if (last) 14.dp else 0.dp
    val colors = PimoteTheme.colors
    Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(top, top, bottom, bottom))
        .background(colors.surface).drawWithContent {
            drawContent()
            val r = 14.dp.toPx()
            val line = 1.dp.toPx()
            val y = if (first) line / 2 else -r * 2
            val end = if (last) size.height - line / 2 else size.height + r * 2
            clipRect {
                drawRoundRect(colors.line, Offset(line / 2, y), Size(size.width - line, end - y),
                    CornerRadius(r), style = Stroke(line))
                if (!last) drawRect(colors.line, Offset(0f, size.height - line), Size(size.width, line))
            }
        }) { content() }
}
