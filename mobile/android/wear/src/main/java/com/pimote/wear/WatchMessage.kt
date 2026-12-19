package com.pimote.wear

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text

@Composable
internal fun rememberMessage(text: String, visuals: Map<String, String> = emptyMap()): TransformingLazyColumnScope.() -> Unit {
    val colors = LocalWatchPalette.current
    val blocks = remember(text, colors) { parseMessage(text, colors) }
    val expanded = remember(text) { mutableStateMapOf<Int, Boolean>() }
    return {
        blocks.forEachIndexed { index, block ->
            when (block) {
                is ReadingBlock.Paragraph -> item { Prose(block, text.length < 60) }
                is ReadingBlock.Picture -> item { WatchImage(block.source, block.alt) }
                ReadingBlock.Rule -> item {
                    Spacer(Modifier.fillMaxWidth(0.68f).height(1.dp).background(colors.primaryContainer))
                }
                is ReadingBlock.Fence -> when (block.language) {
                    "chart", "metrics", "timeline", "map", "mermaid" -> {
                        val ref = if (block.language == "chart" || block.language == "metrics") {
                            chartReference.matchEntire(block.source.trim())?.groupValues?.get(1)
                        } else null
                        val resolved = visuals[ref]
                        if (resolved != null) visual("chart", resolved) else visual(block.language, block.source)
                    }
                    else -> code(block, expanded[index]) { expanded[index] = it }
                }
            }
        }
    }
}

@Composable
private fun Prose(block: ReadingBlock.Paragraph, short: Boolean) {
    val colors = LocalWatchPalette.current
    val style = MaterialTheme.typography
    val heading = block.heading > 0
    val layout = Modifier.fillMaxWidth().padding(start = ((block.listDepth - 1).coerceIn(0, 2) * 8).dp)
    val modifier = when {
        block.tableRow -> layout.background(colors.surfaceContainer, RoundedCornerShape(14.dp)).padding(10.dp)
        block.quote -> layout.drawBehind {
            drawLine(colors.primary, Offset.Zero, Offset(0f, size.height), 4.dp.toPx())
        }.padding(start = 10.dp, end = 4.dp, top = 3.dp, bottom = 3.dp)
        heading -> layout.padding(horizontal = 5.dp, vertical = 4.dp).semantics { heading() }
        else -> layout.padding(horizontal = 6.dp, vertical = 3.dp)
    }
    Text(
        block.text, modifier = modifier,
        color = when {
            heading -> colors.primary
            block.quote -> colors.onSurfaceVariant
            else -> colors.onSurface
        },
        style = when {
            block.heading in 1..2 -> style.titleLarge
            heading -> style.titleMedium
            block.tableRow -> style.bodyMedium
            else -> style.bodyLarge.copy(lineHeight = 20.sp)
        },
        textAlign = if (heading || (short && !block.tableRow && !block.quote && block.listDepth == 0)) TextAlign.Center else TextAlign.Start,
    )
}

private fun TransformingLazyColumnScope.code(block: ReadingBlock.Fence, expanded: Boolean?, toggle: (Boolean) -> Unit) {
    val code = block.source
    val lines = code.count { it == '\n' } + 1
    val open = expanded ?: (lines <= 3 && code.length <= 96)
    val name = if (block.language == "diff" || block.language == "patch") "diff" else "code"
    val size = if (lines == 1) "1 line" else "$lines lines"
    val info = if (block.language.isEmpty() || name == "diff") size else "${block.language.take(20)} · $size"
    command(if (open) "Hide $name" else "Show $name", detail = info) { toggle(!open) }
    if (!open) return
    val ranges = readingRanges(code)
    items(ranges.size) { index ->
        val range = ranges[index]
        val colors = LocalWatchPalette.current
        val snippet = remember(block, index, colors) { highlight(code.substring(range), block.language, colors) }
        Text(
            snippet, modifier = Modifier.fillMaxWidth().background(colors.surfaceContainer, RoundedCornerShape(12.dp)).padding(8.dp),
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace, lineHeight = 16.sp),
        )
    }
}

private val tokens = Regex("""//.*|#.*|"[^"\n]*"|'[^'\n]*'|\b(?:fun|function|def|class|val|var|let|const|if|else|for|while|return|import|from|export|true|false|null|[0-9]+)\b""")

private fun highlight(code: String, language: String, colors: WatchPalette) = buildAnnotatedString {
    if (language == "diff" || language == "patch") {
        code.lineSequence().forEachIndexed { index, line ->
            if (index > 0) append('\n')
            val color = when {
                line.startsWith('+') -> colors.success
                line.startsWith('-') -> colors.error
                line.startsWith("@@") -> colors.link
                else -> colors.onSurfaceVariant
            }
            withStyle(SpanStyle(color = color)) { append(line) }
        }
    } else {
        append(code)
        for (match in tokens.findAll(code)) {
            val color = when (match.value.first()) {
                '#', '/' -> colors.onSurfaceVariant
                '"', '\'' -> colors.warning
                else -> colors.primary
            }
            addStyle(SpanStyle(color = color), match.range.first, match.range.last + 1)
        }
    }
}
